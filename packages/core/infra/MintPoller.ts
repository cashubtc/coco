import type { Logger } from '../logging/Logger.ts';
import type { MintMethod } from '../operations/mint/MintMethodHandler.ts';
import type { MintAdapter } from './MintAdapter.ts';
import { MintQuoteBatchPoller, type MintQuotePoll } from './MintQuoteBatchPoller.ts';
import {
  mintQuoteMethodForKind,
  type QuoteSubscriptionKind,
  type SubscriptionKind,
} from './SubscriptionProtocol.ts';

type QuotePollTask = {
  kind: QuoteSubscriptionKind;
  subId: string;
  filter: string;
};

type PollTask = { kind: 'proof_state' } | QuotePollTask;

export interface MintPollerOptions {
  intervalMs: number;
}

export type ReadMintQuoteStaleTokens = (
  mintUrl: string,
  method: MintMethod,
  quoteIds: readonly string[],
) => Promise<ReadonlyMap<string, string | undefined>>;

export interface MintPollerCallbacks {
  readMintQuoteStaleTokens?: ReadMintQuoteStaleTokens;
  onObservation: (subId: string, payload: unknown, observedStaleToken?: string) => void;
  onIdle?: () => void;
}

/**
 * Single-mint HTTP polling scheduler.
 *
 * Runs at most one non-overlapping polling turn per mint at the configured cadence,
 * batching compatible mint quotes up to the advertised NUT-29 limit (ADR-0006) and
 * batching proof state checks up to 100 unique Ys round-robin.
 */
export class MintPoller {
  private intervalMs: number;
  private nextAllowedAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private closed = false;
  private queue: PollTask[] = [];
  private hasProofBatchTask = false;

  // Active non-proof subscriptions -> active filters (single source of truth for retirement).
  private readonly activeFiltersBySub = new Map<string, Set<string>>();

  // Round-robin proof state tracking for this mint.
  private readonly proofQueue: string[] = [];
  private readonly proofSet = new Set<string>();
  private readonly yToSubs = new Map<string, Set<string>>();
  private readonly subToYs = new Map<string, Set<string>>();

  constructor(
    private readonly mintUrl: string,
    private readonly mintAdapter: MintAdapter,
    private readonly callbacks: MintPollerCallbacks,
    options: MintPollerOptions,
    private readonly logger?: Logger,
    private readonly mintQuoteBatchPoller = new MintQuoteBatchPoller(
      mintAdapter,
      undefined,
      logger,
    ),
  ) {
    this.intervalMs = options.intervalMs;
  }

  addSubscription(subId: string, kind: SubscriptionKind, filters: readonly string[]): void {
    if (this.closed || filters.length === 0) return;

    if (kind === 'proof_state') {
      let subYs = this.subToYs.get(subId);
      if (!subYs) {
        subYs = new Set();
        this.subToYs.set(subId, subYs);
      }
      for (const y of filters) {
        subYs.add(y);
        let subs = this.yToSubs.get(y);
        if (!subs) {
          subs = new Set();
          this.yToSubs.set(y, subs);
        }
        subs.add(subId);
        if (!this.proofSet.has(y)) {
          this.proofSet.add(y);
          this.proofQueue.push(y);
        }
      }
      if (!this.hasProofBatchTask) {
        this.queue.push({ kind: 'proof_state' });
        this.hasProofBatchTask = true;
      }
    } else {
      let activeFilters = this.activeFiltersBySub.get(subId);
      if (!activeFilters) {
        activeFilters = new Set();
        this.activeFiltersBySub.set(subId, activeFilters);
      }
      for (const filter of filters) {
        if (activeFilters.has(filter)) continue;
        activeFilters.add(filter);
        this.queue.push({ subId, kind, filter });
      }
    }

    void this.maybeRun();
  }

  removeFilter(subId: string, filter: string): void {
    const activeFilters = this.activeFiltersBySub.get(subId);
    if (activeFilters) {
      if (activeFilters.delete(filter)) {
        if (activeFilters.size === 0) this.activeFiltersBySub.delete(subId);
        this.queue = this.queue.filter(
          (task) => task.kind === 'proof_state' || task.subId !== subId || task.filter !== filter,
        );
      }
      return;
    }

    const subYs = this.subToYs.get(subId);
    if (!subYs?.delete(filter)) return;
    if (subYs.size === 0) this.subToYs.delete(subId);
    this.detachProofSubscriber(filter, subId);
    this.pruneProofBatchIfEmpty();
  }

  removeSubscription(subId: string): void {
    if (this.activeFiltersBySub.delete(subId)) {
      this.queue = this.queue.filter((task) => task.kind === 'proof_state' || task.subId !== subId);
    }

    const ys = this.subToYs.get(subId);
    if (ys) {
      for (const y of ys) this.detachProofSubscriber(y, subId);
      this.subToYs.delete(subId);
      this.pruneProofBatchIfEmpty();
    }

    if (this.queue.length === 0) this.clearTimer();
  }

  /**
   * Update the polling interval for this mint.
   * When `clampDeadline` is true (e.g. live WS failure), shorten any longer armed wait so
   * fallback polling kicks in within the new interval rather than waiting out the slow timer.
   */
  setInterval(intervalMs: number, options?: { clampDeadline?: boolean }): void {
    this.intervalMs = intervalMs;
    if (options?.clampDeadline && !this.closed && !this.running) {
      const clamped = Date.now() + intervalMs;
      if (this.nextAllowedAt > clamped) {
        this.nextAllowedAt = clamped;
        if (this.timer !== undefined) this.scheduleNext();
      }
    }
  }

  getInterval(): number {
    return this.intervalMs;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Re-arm the schedule, preserving the remaining deadline and any in-flight turn. */
  ensure(): void {
    if (this.closed) return;
    void this.maybeRun();
  }

  close(): void {
    this.closed = true;
    this.clearTimer();
    this.queue = [];
    this.hasProofBatchTask = false;
    this.activeFiltersBySub.clear();
    this.proofQueue.length = 0;
    this.proofSet.clear();
    this.yToSubs.clear();
    this.subToYs.clear();
  }

  private detachProofSubscriber(y: string, subId: string): void {
    const subs = this.yToSubs.get(y);
    if (!subs) return;
    subs.delete(subId);
    if (subs.size === 0) {
      this.yToSubs.delete(y);
      this.proofSet.delete(y);
      const idx = this.proofQueue.indexOf(y);
      if (idx >= 0) this.proofQueue.splice(idx, 1);
    }
  }

  private pruneProofBatchIfEmpty(): void {
    if (this.yToSubs.size === 0 && this.hasProofBatchTask) {
      this.queue = this.queue.filter((task) => task.kind !== 'proof_state');
      this.hasProofBatchTask = false;
    }
  }

  private isTaskActive(task: PollTask): boolean {
    if (this.closed) return false;
    if (task.kind === 'proof_state') return this.hasProofBatchTask && this.yToSubs.size > 0;
    return this.activeFiltersBySub.get(task.subId)?.has(task.filter) === true;
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleNext(): void {
    this.clearTimer();
    if (this.closed || this.running || this.queue.length === 0) return;
    const timer = setTimeout(
      () => {
        if (this.closed || this.timer !== timer) return;
        this.timer = undefined;
        void this.maybeRun();
      },
      Math.max(0, this.nextAllowedAt - Date.now()),
    );
    this.timer = timer;
  }

  private async maybeRun(): Promise<void> {
    if (this.closed || this.running) return;
    this.clearTimer();
    while (this.queue.length > 0 && !this.isTaskActive(this.queue[0]!)) {
      this.queue.shift();
    }
    if (this.queue.length === 0) return;
    if (Date.now() < this.nextAllowedAt) {
      // A timer can wake before the wall-clock deadline; keep queued work scheduled.
      this.scheduleNext();
      return;
    }

    this.running = true;
    const task = this.queue.shift()!;
    let opportunity: PollTask[] = [task];

    try {
      const mintQuotePoll = await this.prepareMintQuotePoll(task);
      // Subscriptions may retire during discovery. Select only live filters.
      opportunity = this.selectOpportunity(task, mintQuotePoll);
      if (opportunity.length > 0) await this.performOpportunity(opportunity, mintQuotePoll);
      this.requeueOpportunity(opportunity);
    } catch (err) {
      this.logger?.error('Polling task error', { mintUrl: this.mintUrl, err });
      this.requeueOpportunity(opportunity);
    } finally {
      this.nextAllowedAt = Date.now() + this.intervalMs;
      this.running = false;
      this.scheduleNext();
      if (!this.closed && this.queue.length === 0) {
        this.callbacks.onIdle?.();
      }
    }
  }

  private async prepareMintQuotePoll(task: PollTask): Promise<MintQuotePoll | undefined> {
    if (task.kind === 'proof_state') return;
    const method = mintQuoteMethodForKind(task.kind);
    if (method) return this.mintQuoteBatchPoller.preparePoll(this.mintUrl, method);
  }

  private selectOpportunity(first: PollTask, mintQuotePoll?: MintQuotePoll): PollTask[] {
    const selected = this.isTaskActive(first) ? [first] : [];
    if (!mintQuotePoll || first.kind === 'proof_state') return selected;
    const { limit } = mintQuotePoll;
    if (limit === 1 && selected.length) return selected;

    const selectedQuoteIds = new Set(selected.length ? [first.filter] : []);
    const remaining: PollTask[] = [];
    for (const candidate of this.queue) {
      if (!this.isTaskActive(candidate)) continue;
      if (candidate.kind === 'proof_state' || candidate.kind !== first.kind) {
        remaining.push(candidate);
        continue;
      }
      if (selectedQuoteIds.has(candidate.filter) || selectedQuoteIds.size < limit) {
        selected.push(candidate);
        selectedQuoteIds.add(candidate.filter);
      } else {
        remaining.push(candidate);
      }
    }
    this.queue = remaining;
    return selected;
  }

  private requeueOpportunity(opportunity: PollTask[]): void {
    if (this.closed) return;
    for (const task of opportunity) {
      if (task.kind === 'proof_state') {
        // Removing the last proof interest can retire the in-flight batch sentinel, and a new
        // proof interest may already have queued its replacement before this turn finishes.
        if (
          this.isTaskActive(task) &&
          !this.queue.some((queued) => queued.kind === 'proof_state')
        ) {
          this.queue.push(task);
        }
        continue;
      }
      if (this.isTaskActive(task)) {
        this.queue.push(task);
      }
    }
  }

  private async performOpportunity(
    opportunity: PollTask[],
    mintQuotePoll?: MintQuotePoll,
  ): Promise<void> {
    const first = opportunity[0]!;
    if (first.kind === 'proof_state') {
      await this.pollProofBatch();
      return;
    }

    if (mintQuotePoll) {
      const quoteTasks = opportunity.filter(
        (task): task is QuotePollTask => task.kind !== 'proof_state',
      );
      const activeQuoteIds = () => [
        ...new Set(quoteTasks.filter((task) => this.isTaskActive(task)).map((task) => task.filter)),
      ];
      const method = mintQuoteMethodForKind(first.kind);
      let tokens: ReadonlyMap<string, string | undefined> | undefined;
      if (method && method !== 'bolt11' && this.callbacks.readMintQuoteStaleTokens) {
        try {
          tokens = await this.callbacks.readMintQuoteStaleTokens(
            this.mintUrl,
            method,
            activeQuoteIds(),
          );
        } catch (error) {
          // Keep polling, but the response cannot confirm any local issuance without a token.
          this.logger?.warn('Failed to read mint quote accounting markers before polling', {
            mintUrl: this.mintUrl,
            method,
            errorName: error instanceof Error ? error.name : typeof error,
          });
        }
      }
      // Interests may have retired while reading the tokens. Dispatch without another yield.
      const quoteIds = activeQuoteIds();
      if (!quoteIds.length) return;
      const result = await mintQuotePoll.poll(quoteIds);
      if (this.closed) return;

      const outcomesByQuoteId = new Map(
        result.outcomes.map((outcome) => [outcome.quoteId, outcome]),
      );
      for (const task of quoteTasks) {
        if (!this.isTaskActive(task)) continue;
        const outcome = outcomesByQuoteId.get(task.filter);
        if (outcome?.status === 'updated') {
          const token = tokens?.get(task.filter);
          if (token === undefined) this.callbacks.onObservation(task.subId, outcome.snapshot);
          else this.callbacks.onObservation(task.subId, outcome.snapshot, token);
        }
      }
      return;
    }

    let payload: unknown;
    switch (first.kind) {
      case 'bolt11_melt_quote':
        payload = await this.mintAdapter.checkMeltQuote(this.mintUrl, first.filter);
        break;
      case 'bolt12_melt_quote':
        payload = await this.mintAdapter.checkMeltQuoteBolt12(this.mintUrl, first.filter);
        break;
      case 'onchain_melt_quote':
        payload = await this.mintAdapter.checkMeltQuoteOnchain(this.mintUrl, first.filter);
        break;
      default: {
        // Only mint kinds may remain here, so adding a melt kind requires a case above.
        const unmappedMintKind: `${string}_mint_quote` = first.kind;
        throw new Error(`Unsupported polling task: ${unmappedMintKind}`);
      }
    }
    if (!this.isTaskActive(first)) return;
    this.callbacks.onObservation(first.subId, payload);
  }

  private async pollProofBatch(): Promise<void> {
    if (this.proofQueue.length === 0 || this.yToSubs.size === 0) return;

    const selected: string[] = [];
    const selectedSet = new Set<string>();
    let remaining = this.proofQueue.length;
    // Pull up to 100 unique Ys in round robin.
    while (selected.length < 100 && remaining > 0 && this.proofQueue.length > 0) {
      remaining--;
      const y = this.proofQueue.shift()!;
      const subs = this.yToSubs.get(y);
      if (subs && subs.size > 0 && !selectedSet.has(y)) {
        selected.push(y);
        selectedSet.add(y);
        this.proofQueue.push(y); // rotate for fairness
      } else if (subs && subs.size > 0) {
        continue;
      } else {
        this.proofSet.delete(y);
      }
    }
    if (selected.length === 0) return;

    const results = await this.mintAdapter.checkProofStates(this.mintUrl, selected);
    if (this.closed) return;

    for (let i = 0; i < results.length; i++) {
      const payload = results[i] as { Y?: unknown } | undefined;
      const yFromPayload = typeof payload?.Y === 'string' ? payload.Y : undefined;
      const y = yFromPayload ?? selected[i] ?? '';
      if (!y) continue;
      const subs = this.yToSubs.get(y);
      if (!subs) continue;
      for (const subId of subs) {
        this.callbacks.onObservation(subId, payload);
      }
    }
  }
}
