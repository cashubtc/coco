import type { EventBus, CoreEvents } from '@core/events';
import type { Logger } from '../../logging/Logger.ts';
import type { MintMethod, MintOperationService } from '@core/operations/mint';
import { canReplaceMint } from '../../operations/mint/MintOperation.ts';
import type { MintQuoteRef } from '../../models/QuoteIdentity.ts';
import { mintQuoteLockKey } from '../../operations/MintScopedLock.ts';
import type {
  BatchMintQuoteClaims,
  BatchMintCandidate,
} from '../../operations/batchMint/BatchMintQuoteClaims.ts';
import { isMintSwapQuiescentState } from '../../operations/mintSwap/MintSwapOperation.ts';
import type { QuoteLifecycle } from '../../quotes/QuoteLifecycle.ts';
import type { MintService } from '../MintService.ts';

export interface MintOperationProcessorOptions {
  /** Window for collecting automatic quote claims into one batch, in ms. Defaults to `3000`. */
  processIntervalMs?: number;
  /** Claim cached and newly observed Mint Quote value automatically. Defaults to `true`. */
  autoClaimMintQuotes?: boolean;
  /**
   * Claim compatible quotes together through Batch Mint Operations. Defaults to `true`; `false`
   * claims one standalone Mint Operation per quote.
   */
  batchMintQuotes?: boolean;
}

export class MintOperationProcessor {
  private readonly mintOperations: MintOperationService;
  /** Set only while `batchMintQuotes` is on. */
  private readonly batchMintQuoteClaims?: BatchMintQuoteClaims;
  private readonly quoteLifecycle: QuoteLifecycle;
  private readonly mintService: Pick<MintService, 'isTrustedMint'>;
  private readonly bus: EventBus<CoreEvents>;
  private readonly logger?: Logger;

  private running = false;
  private started = false;
  private stopping?: Promise<void>;
  private readonly subscriptions: Array<() => void> = [];
  private claimingQuotes = new Set<string>();
  /** A direct reassessment takes precedence over a later collection window. */
  private quoteClaimsNeedingFollowUp = new Map<string, boolean>();
  private readonly failures = new Map<string, { replaceable: boolean; attempted?: string }>();
  private claimTasks = new Set<Promise<void>>();
  /** Quote claims collected during the current processing turn, claimed together when it ends. */
  private collectedClaims = new Map<string, MintQuoteRef>();
  private collectionTimer?: ReturnType<typeof setTimeout>;
  /** Quote claims skipped because an active Mint Swap coordinates the quote. */
  private quotesAwaitingParentStop = new Map<
    string,
    { mintUrl: string; method: MintMethod; quoteId: string }
  >();

  private readonly processIntervalMs: number;
  private readonly autoClaimMintQuotes: boolean;

  constructor(
    mintOperations: MintOperationService,
    quoteLifecycle: QuoteLifecycle,
    mintService: Pick<MintService, 'isTrustedMint'>,
    bus: EventBus<CoreEvents>,
    logger?: Logger,
    options?: MintOperationProcessorOptions,
    /** Without it, every quote is claimed as a standalone Mint Operation. */
    batchMintQuoteClaims?: BatchMintQuoteClaims,
  ) {
    this.mintOperations = mintOperations;
    this.quoteLifecycle = quoteLifecycle;
    this.mintService = mintService;
    this.bus = bus;
    this.logger = logger;

    // Apply options with defaults
    this.processIntervalMs = options?.processIntervalMs ?? 3000;
    this.autoClaimMintQuotes = options?.autoClaimMintQuotes ?? true;
    this.batchMintQuoteClaims =
      (options?.batchMintQuotes ?? true) ? batchMintQuoteClaims : undefined;
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.started || this.stopping) return;
    this.started = true;
    this.running = true;
    this.logger?.info('MintOperationProcessor started');

    if (!this.autoClaimMintQuotes) return;
    const schedule = (ref: MintQuoteRef, collect?: boolean) =>
      this.scheduleQuoteClaim(ref.mintUrl, ref.method, ref.quoteId, collect);
    const settled = (quote: MintQuoteRef) => {
      this.failures.delete(mintQuoteLockKey(quote));
      schedule(quote, false);
    };
    this.subscriptions.push(
      this.bus.on('mint-quote:updated', (ref) => {
        if (!this.batchMintQuoteClaims?.isOwnObservation(ref.quote)) schedule(ref);
      }),
      this.bus.on('mint-op:pending', ({ operation }) => {
        if (operation.state === 'pending') schedule(operation, false);
      }),
      this.bus.on('mint-op:finalized', ({ operation }) => settled(operation)),
      this.bus.on('mint-op:failed', ({ operation }) => {
        const key = mintQuoteLockKey(operation);
        this.failures.set(key, {
          replaceable: canReplaceMint(operation),
          attempted: this.failures.get(key)?.attempted,
        });
        schedule(operation, false);
      }),
      this.bus.on('batch-mint-op:finalized', ({ operation }) => {
        for (const { quoteId } of operation.members) {
          const ref = { mintUrl: operation.mintUrl, method: operation.method, quoteId };
          this.failures.delete(mintQuoteLockKey(ref));
          schedule(ref, operation.method !== 'bolt11' && !!this.batchMintQuoteClaims);
        }
      }),
      this.bus.on('batch-mint-op:failed', ({ operation }) => {
        for (const { quoteId } of operation.members)
          schedule({ mintUrl: operation.mintUrl, method: operation.method, quoteId }, false);
      }),
      // A stopped parent emits no quote event, so revisit claims it was coordinating.
      this.bus.on('mint-swap:updated', ({ state }) => {
        if (!isMintSwapQuiescentState(state)) return;
        const awaiting = Array.from(this.quotesAwaitingParentStop.values());
        this.quotesAwaitingParentStop.clear();
        for (const quote of awaiting) schedule(quote);
      }),
    );
    this.schedulePendingQuoteClaims();
  }

  discardCollectedClaims(mintUrl: string): void {
    for (const [key, ref] of this.collectedClaims) {
      if (ref.mintUrl === mintUrl) this.collectedClaims.delete(key);
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.running = false;
    const task = this.finishStop();
    this.stopping = task;
    return task;
  }

  private async finishStop(): Promise<void> {
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    this.failures.clear();
    this.quotesAwaitingParentStop.clear();

    // Discard claims collected for a turn that will not run.
    if (this.collectionTimer) {
      clearTimeout(this.collectionTimer);
      this.collectionTimer = undefined;
    }
    this.collectedClaims.clear();

    // Drain claims that already started; their remote requests may complete.
    while (this.claimTasks.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    this.logger?.info('MintOperationProcessor stopped');
  }

  /**
   * Wait until no automatic claim is running or collected for the current batch window.
   * Stopping discards collected claims, so a wait in progress resolves once started claims drain.
   */
  async waitForCompletion(): Promise<void> {
    while (this.claimTasks.size > 0 || this.collectedClaims.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** With `collect`, the claim joins the current processing turn so it can be batched. */
  private scheduleQuoteClaim(
    mintUrl: string,
    method: MintMethod,
    quoteId: string,
    collect = this.batchMintQuoteClaims !== undefined,
  ): void {
    if (!this.running || !this.autoClaimMintQuotes) {
      return;
    }

    const key = mintQuoteLockKey({ mintUrl, method, quoteId });
    if (this.claimingQuotes.has(key)) {
      this.quoteClaimsNeedingFollowUp.set(
        key,
        collect && this.quoteClaimsNeedingFollowUp.get(key) !== false,
      );
      this.logger?.debug('Mint quote claim already in progress', {
        mintUrl,
        method,
        quoteId,
      });
      return;
    }

    if (collect) {
      this.collectQuoteClaim(key, { mintUrl, method, quoteId });
      return;
    }

    // An immediate claim supersedes one collected for the current turn.
    this.collectedClaims.delete(key);
    this.processClaims([[key, { mintUrl, method, quoteId }]], false);
  }

  /** Collect a claim into the current processing turn, opening one if none is open. */
  private collectQuoteClaim(key: string, quote: MintQuoteRef): void {
    if (!this.running) return;
    this.collectedClaims.set(key, quote);
    if (this.collectionTimer) return;
    this.collectionTimer = setTimeout(() => {
      this.collectionTimer = undefined;
      const claims = Array.from(this.collectedClaims);
      this.collectedClaims.clear();
      this.processClaims(claims, true);
    }, this.processIntervalMs);
  }

  /** One decision per identity. Pending owners keep their own outputs and never enter a batch. */
  private processClaims(claims: Array<[string, MintQuoteRef]>, batch: boolean): void {
    if (!this.running || !claims.length) return;
    for (const [key] of claims) this.claimingQuotes.add(key);
    this.trackClaimTask(async () => {
      try {
        const available: BatchMintCandidate[] = [];
        for (const [key, ref] of claims) {
          if (!this.running) return;
          try {
            // Mark before reading the parent so a concurrent stop cannot lose the wake-up.
            this.quotesAwaitingParentStop.set(key, ref);
            if (!(await this.mintOperations.canResolve(ref))) continue;
            this.quotesAwaitingParentStop.delete(key);
            const failure = this.failures.get(key);
            const claim =
              batch && !failure
                ? await this.mintOperations.getMintQuoteClaimCandidate(ref)
                : await this.mintOperations.getMintQuoteClaim(ref, !!failure);
            if (!claim || !this.running) continue;
            if (claim.kind === 'candidate') {
              available.push({ ...ref, unit: claim.quote.unit });
              continue;
            }
            if (claim.kind === 'available' && failure) {
              // One eligible replacement for each payment/keyset combination. Self-generated
              // pending events and observation timestamps cannot reset the limit.
              if (failure.attempted === claim.evidence) continue;
              const retry = failure.replaceable || failure.attempted !== undefined;
              failure.attempted = claim.evidence;
              if (!retry) continue;
            }
            await this.mintOperations.claimMintQuote(claim);
          } catch (error) {
            this.logClaimFailure(ref, error);
          }
        }
        if (this.running && available.length)
          await this.batchMintQuoteClaims?.claimMintQuotes(available, (ref) =>
            this.scheduleQuoteClaim(ref.mintUrl, ref.method, ref.quoteId, false),
          );
      } catch (error) {
        this.logger?.warn('Failed to claim collected mint quotes', {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        for (const [key, quote] of claims) this.finishQuoteClaim(key, quote);
      }
    });
  }

  private finishQuoteClaim(key: string, { mintUrl, method, quoteId }: MintQuoteRef): void {
    this.claimingQuotes.delete(key);
    const collect = this.quoteClaimsNeedingFollowUp.get(key);
    this.quoteClaimsNeedingFollowUp.delete(key);
    if (collect !== undefined && this.running)
      this.scheduleQuoteClaim(mintUrl, method, quoteId, collect);
  }

  private logClaimFailure(quote: MintQuoteRef, error: unknown): void {
    this.logger?.warn('Failed to check or claim mint quote', {
      ...quote,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private trackClaimTask(run: () => Promise<void>): void {
    const task = run();
    this.claimTasks.add(task);
    task.finally(() => {
      this.claimTasks.delete(task);
    });
  }

  private schedulePendingQuoteClaims(): void {
    this.trackClaimTask(async () => {
      try {
        // Completed quotes are absent from the quote backlog but can still have pending
        // operations (for example after issuance in another session).
        const [quotes, operations] = await Promise.all([
          this.quoteLifecycle.getPendingMintQuotes(),
          this.mintOperations.getPendingOperations(),
        ]);
        const interests = new Map<
          string,
          { mintUrl: string; method: MintMethod; quoteId: string }
        >();
        for (const interest of [...quotes, ...operations]) {
          interests.set(`${interest.mintUrl}::${interest.method}::${interest.quoteId}`, interest);
        }
        // Startup discovery claims only for trusted mints; claiming would contact the mint.
        const trustedByMint = new Map<string, boolean>();
        for (const interest of interests.values()) {
          if (!this.running) return;
          let trusted = trustedByMint.get(interest.mintUrl);
          if (trusted === undefined) {
            trusted = await this.mintService.isTrustedMint(interest.mintUrl);
            trustedByMint.set(interest.mintUrl, trusted);
            if (!this.running) return;
          }
          if (!trusted) {
            this.logger?.debug('Skipping pending mint quote claim for untrusted mint', {
              mintUrl: interest.mintUrl,
              method: interest.method,
              quoteId: interest.quoteId,
            });
            continue;
          }
          this.scheduleQuoteClaim(interest.mintUrl, interest.method, interest.quoteId);
        }
      } catch (error) {
        this.logger?.warn('Failed to claim pending mint quotes on startup', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
}
