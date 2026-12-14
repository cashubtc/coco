import type { ProofState } from '@cashu/cashu-ts';
import type { EventBus, CoreEvents } from '@core/events';
import type { SubscriptionManager, UnsubscribeHandler } from '@core/infra/SubscriptionManager.ts';
import type { Logger } from '../../logging/Logger.ts';
import type { MintService } from '../MintService';
import type {
  SendOperationService,
  SendProofObservationTarget,
} from '../../operations/send/SendOperationService';
import { buildYHexMapsForSecrets } from '../../utils.ts';

type ProofKey = string;
function toKey(mintUrl: string, secret: string): ProofKey {
  return `${mintUrl}::${secret}`;
}

type ProofStateNotification = { Y: string; state: ProofState['state'] };

// Object identity distinguishes a revoked watch from a replacement for the same proof.
interface ProofWatch extends SendProofObservationTarget {
  processing?: boolean;
  repeated?: boolean;
  release?: UnsubscribeHandler;
}

export interface ProofStateWatcherOptions {
  /** Discover subscriptions for pending Sends on start (default: true); recovery runs separately. */
  watchExistingInflightOnStart?: boolean;
}

export class ProofStateWatcherService {
  private running = false;
  private started = false;
  private stopping?: Promise<void>;
  private readonly watches = new Map<ProofKey, ProofWatch>();
  private offProofsStateChanged?: () => void;
  private offProofsSaved?: () => void;
  private offSendPending?: () => void;
  private offSendFinalized?: () => void;
  private readonly subscriptionTasks = new Map<Promise<void>, string>();
  private readonly options: ProofStateWatcherOptions;

  constructor(
    private readonly subs: SubscriptionManager,
    private readonly mintService: Pick<MintService, 'isTrustedMint'>,
    private readonly sendOperationService: Pick<
      SendOperationService,
      | 'getPendingOperations'
      | 'getProofObservationTargets'
      | 'advancePendingOperation'
      | 'applyProofStateObservation'
    >,
    private readonly bus: EventBus<CoreEvents>,
    private readonly logger?: Logger,
    options: ProofStateWatcherOptions = { watchExistingInflightOnStart: true },
  ) {
    this.options = { ...options };
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.started || this.stopping) return;
    this.started = true;
    this.running = true;
    this.offProofsStateChanged = this.bus.on(
      'proofs:state-changed',
      ({ mintUrl, secrets, state }) => {
        if (state === 'inflight' || state === 'spent')
          this.runIfActive(() => this.watchProof(mintUrl, secrets));
      },
    );
    this.offProofsSaved = this.bus.on('proofs:saved', ({ mintUrl, proofs }) =>
      this.runIfActive(() =>
        this.watchProof(
          mintUrl,
          proofs.filter((proof) => proof.state === 'inflight').map((proof) => proof.secret),
        ),
      ),
    );
    this.offSendPending = this.bus.on('send:pending', ({ operationId }) =>
      this.runIfActive(() => this.discoverPendingSend(operationId)),
    );
    this.offSendFinalized = this.bus.on('send:finalized', ({ operationId }) =>
      this.runIfActive(() => this.retireWatches((watch) => watch.operationId === operationId)),
    );
    if (this.options.watchExistingInflightOnStart ?? true) {
      this.runIfActive(() => this.bootstrapInflightProofs());
    }
  }

  /**
   * Stop accepting work and release subscriptions, including acquisitions already in progress.
   * Started operation checks and notification processing may still finish and publish
   * events afterward under ADR-0014.
   */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.running = false;
    const task = this.finishStop();
    this.stopping = task;
    return task;
  }

  private async finishStop(): Promise<void> {
    if (this.offProofsStateChanged) {
      try {
        this.offProofsStateChanged();
      } catch {
        // ignore
      } finally {
        this.offProofsStateChanged = undefined;
      }
    }

    if (this.offProofsSaved) {
      try {
        this.offProofsSaved();
      } catch {
        // ignore
      } finally {
        this.offProofsSaved = undefined;
      }
    }

    this.offSendPending?.();
    this.offSendPending = undefined;
    this.offSendFinalized?.();
    this.offSendFinalized = undefined;
    await this.retireWatches(() => true);
    await Promise.allSettled(this.subscriptionTasks.keys());
    this.logger?.info('ProofStateWatcherService stopped');
  }

  private runIfActive(work: () => Promise<void>): void {
    if (!this.running) return;
    void work().catch((err) => {
      this.logger?.warn('Proof watcher processing failed', { err });
    });
  }

  /** Proof events are hints. Reconcile only the watches that existed before this read. */
  async watchProof(mintUrl: string, secrets: string[]): Promise<void> {
    if (!this.running || secrets.length === 0) return;
    const previous = secrets.map((secret) => this.watches.get(toKey(mintUrl, secret)));
    const targets = await this.sendOperationService.getProofObservationTargets({
      mintUrl,
      secrets,
    });
    if (!this.running) return;

    const inflight = new Map<string, string>();
    const owners = new Set<string>();
    for (const target of targets) {
      if (target.state === 'inflight') inflight.set(target.secret, target.operationId);
      else owners.add(target.operationId);
    }
    const releases: Promise<void>[] = [];
    for (const watch of previous) {
      if (!watch || !this.isCurrent(watch) || inflight.get(watch.secret) === watch.operationId)
        continue;
      owners.add(watch.operationId);
      releases.push(this.retire(watch));
    }
    await Promise.all([
      ...releases,
      this.watchTargets(targets),
      ...Array.from(owners, (id) => this.sendOperationService.advancePendingOperation(id)),
    ]);
  }

  private isCurrent(watch: ProofWatch): boolean {
    return this.watches.get(toKey(watch.mintUrl, watch.secret)) === watch;
  }

  private async trackSubscription(mintUrl: string, task: Promise<void>): Promise<void> {
    this.subscriptionTasks.set(task, mintUrl);
    try {
      await task;
    } finally {
      this.subscriptionTasks.delete(task);
    }
  }

  private async watchTargets(targets: SendProofObservationTarget[]): Promise<void> {
    if (!this.running) return;
    const claimed: ProofWatch[] = [];
    for (const target of targets) {
      const key = toKey(target.mintUrl, target.secret);
      if (target.state !== 'inflight' || this.watches.has(key)) continue;
      const watch = { ...target };
      this.watches.set(key, watch);
      claimed.push(watch);
    }
    if (!claimed.length) return;
    try {
      await this.trackSubscription(claimed[0]!.mintUrl, this.acquireProofWatch(claimed));
    } finally {
      // A failed or obsolete acquisition must not prevent a later request.
      for (const watch of claimed) {
        if (!watch.release && this.isCurrent(watch))
          this.watches.delete(toKey(watch.mintUrl, watch.secret));
      }
    }
  }

  private async acquireProofWatch(claimed: ProofWatch[]): Promise<void> {
    const mintUrl = claimed[0]!.mintUrl;
    if (!(await this.mintService.isTrustedMint(mintUrl)) || !this.running) return;

    // A spend can commit during discovery, before these watches can be invalidated.
    // Recheck each Send by id, which also handles legacy outputs with no local row.
    const bySecret = new Map(claimed.map((watch) => [watch.secret, watch]));
    const eligible = new Set<ProofWatch>();
    for (const id of new Set(claimed.map((watch) => watch.operationId))) {
      if (!this.running) return;
      const targets = await this.sendOperationService.getProofObservationTargets(id);
      for (const target of targets) {
        const watch = bySecret.get(target.secret);
        if (watch?.operationId === id && target.state === 'inflight') eligible.add(watch);
      }
    }
    const active = [...eligible].filter((watch) => this.isCurrent(watch));
    if (!this.running || !active.length) return;

    const { yHexBySecret } = buildYHexMapsForSecrets(active.map((watch) => watch.secret));
    const byY = new Map(active.map((watch) => [yHexBySecret.get(watch.secret)!, watch]));
    const subscription = await this.subs.subscribeBatch<ProofStateNotification>(
      mintUrl,
      'proof_state',
      [...byY.keys()],
      ({ Y, state }) => {
        const watch = byY.get(Y);
        if (state === 'SPENT' && watch) this.runIfActive(() => this.observeSpent(watch));
      },
    );

    // A watch can retire during acquisition. Install every live release before awaiting
    // stale filter cleanup so a concurrent retirement can release its own filter.
    const stale: string[] = [];
    for (const [y, watch] of byY) {
      if (this.isCurrent(watch)) watch.release = () => subscription.removeFilter(y);
      else stale.push(y);
    }
    if (stale.length === byY.size) return subscription.unsubscribe();
    await Promise.all(stale.map((y) => subscription.removeFilter(y)));
  }

  private async observeSpent(watch: ProofWatch): Promise<void> {
    if (!this.isCurrent(watch)) return;
    if (watch.processing) {
      watch.repeated = true;
      return;
    }
    watch.processing = true;
    try {
      // Coalesce overlapping SPENT notifications. If application fails, the duplicate
      // is still evidence for a new attempt as long as this Send owns the proof.
      do {
        watch.repeated = false;
        await this.applySpent(watch);
      } while (watch.repeated && this.running && this.isCurrent(watch));
    } finally {
      watch.processing = false;
    }
  }

  private async applySpent(watch: ProofWatch): Promise<void> {
    const { operationId, mintUrl, secret } = watch;
    try {
      await this.sendOperationService.applyProofStateObservation(operationId, [secret]);
      await this.retire(watch);
    } catch (err) {
      this.logger?.warn('Failed to apply Send proof observation', { operationId, mintUrl, err });
      if (!this.running || !this.isCurrent(watch)) return;
      // Preserve a valid watch on transient failure, but drop stale ownership.
      const current = await this.sendOperationService.getProofObservationTargets(operationId);
      if (!current.some((proof) => proof.secret === secret && proof.state === 'inflight'))
        await this.retire(watch);
    }
  }

  private async discoverPendingSend(operationId: string): Promise<void> {
    try {
      await this.sendOperationService.advancePendingOperation(operationId);
      if (!this.running) return;
      const targets = await this.sendOperationService.getProofObservationTargets(operationId);
      if (this.running) await this.watchTargets(targets);
    } catch (err) {
      this.logger?.warn('Failed to discover pending Send', { operationId, err });
    }
  }

  private async bootstrapInflightProofs(): Promise<void> {
    const operations = await this.sendOperationService.getPendingOperations();
    // Operation Recovery owns startup mint checks. Discovery uses only local evidence, so a
    // stalled legacy check cannot delay subscriptions for other Sends. Transport polling remains
    // responsible for observing current proof state alongside WebSocket notifications.
    for (const operation of operations) {
      if (!this.running) return;
      await this.discoverPendingSend(operation.id);
    }
  }

  private async retire(watch: ProofWatch): Promise<void> {
    if (!this.isCurrent(watch)) return;
    this.watches.delete(toKey(watch.mintUrl, watch.secret));
    if (!watch.release) return;
    try {
      await this.trackSubscription(watch.mintUrl, watch.release());
    } catch (err) {
      this.logger?.warn('Failed to unsubscribe proof watcher', { mintUrl: watch.mintUrl, err });
    }
  }

  private async retireWatches(matches: (watch: ProofWatch) => boolean): Promise<void> {
    const watches = [...this.watches.values()].filter(matches);
    await Promise.all(watches.map((watch) => this.retire(watch)));
  }

  async stopWatchingMint(mintUrl: string): Promise<void> {
    this.logger?.info('Stopping all proof watchers for mint', { mintUrl });
    // Drain only the revoked subscriptions. A replacement can start during cleanup.
    const pending: Promise<void>[] = [];
    for (const [task, mint] of this.subscriptionTasks) {
      if (mint === mintUrl) pending.push(task);
    }
    await this.retireWatches((watch) => watch.mintUrl === mintUrl);
    await Promise.allSettled(pending);
    this.logger?.info('Stopped proof watchers for mint', { mintUrl });
  }
}
