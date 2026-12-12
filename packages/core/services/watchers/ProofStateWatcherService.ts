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

export interface ProofStateWatcherOptions {
  /** Discover subscriptions for pending Sends on start (default: true); recovery runs separately. */
  watchExistingInflightOnStart?: boolean;
}

export class ProofStateWatcherService {
  private running = false;
  private started = false;
  private stopping?: Promise<void>;
  private unsubscribeByKey = new Map<ProofKey, UnsubscribeHandler>();
  private inflightByKey = new Set<ProofKey>();
  // Each key maps to the acquisition that owns it, so a stale acquisition never releases a newer one.
  private readonly acquiringKeys = new Map<ProofKey, symbol>();
  private offProofsStateChanged?: () => void;
  private offProofsSaved?: () => void;
  private offSendPending?: () => void;
  private offSendFinalized?: () => void;
  private readonly subscriptionTasks = new Map<Promise<void>, string>();
  // A trust check, a late handle and its callbacks all belong to the same mint generation.
  private readonly mintGenerations = new Map<string, number>();
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly targetsByProofKey = new Map<ProofKey, SendProofObservationTarget>();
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
      ({ mintUrl, secrets, state }) =>
        this.runIfActive(async () => {
          try {
            if (state === 'inflight') await this.watchProof(mintUrl, secrets);
            else if (state === 'spent') {
              const targets = await this.sendOperationService.getProofObservationTargets({
                mintUrl,
                secrets,
              });
              if (!this.running) return;
              const operationIds = new Set(targets.map((target) => target.operationId));
              for (const secret of secrets) {
                if (!this.running) return;
                const key = toKey(mintUrl, secret);
                const target = this.targetsByProofKey.get(key);
                if (target) operationIds.add(target.operationId);
                await this.stopWatching(key);
              }
              for (const id of operationIds) {
                if (!this.running) return;
                await this.sendOperationService.advancePendingOperation(id);
              }
            }
          } catch (err) {
            this.logger?.warn('Failed to handle proof observation targets', { mintUrl, err });
          }
        }),
    );
    this.offProofsSaved = this.bus.on('proofs:saved', ({ mintUrl, proofs }) =>
      this.runIfActive(async () => {
        try {
          await this.watchProof(
            mintUrl,
            proofs.filter((proof) => proof.state === 'inflight').map((proof) => proof.secret),
          );
        } catch (err) {
          this.logger?.warn('Failed to observe saved Send proofs', { mintUrl, err });
        }
      }),
    );
    this.offSendPending = this.bus.on('send:pending', ({ operation }) => {
      // Send publishes while holding its operation lock. Discovery runs after publication returns.
      if (!this.running) return;
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        void this.runIfActive(() => this.discoverPendingSend(operation.id));
      }, 0);
      this.pendingTimers.add(timer);
    });
    this.offSendFinalized = this.bus.on('send:finalized', ({ operationId }) =>
      this.runIfActive(async () => {
        for (const [key, target] of this.targetsByProofKey) {
          if (!this.running) return;
          if (target.operationId !== operationId) continue;
          this.targetsByProofKey.delete(key);
          await this.stopWatching(key);
        }
      }),
    );
    if (this.options.watchExistingInflightOnStart ?? true) {
      void this.runIfActive(() => this.bootstrapInflightProofs()).catch((err) => {
        this.logger?.warn('Failed to discover pending Send observations', { err });
      });
    }
  }

  /**
   * Stop accepting work and release subscriptions, including acquisitions already in progress.
   * Started operation checks and notification processing may finish and publish events afterward;
   * awaiting them here would deadlock an event listener that awaits stop().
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
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
    while (this.subscriptionTasks.size > 0) {
      await Promise.allSettled(this.subscriptionTasks.keys());
    }
    this.targetsByProofKey.clear();

    const entries = Array.from(this.unsubscribeByKey.entries());
    this.unsubscribeByKey.clear();
    for (const [key, unsub] of entries) {
      try {
        await unsub();
        this.logger?.debug('Stopped watching proof', { key });
      } catch (err) {
        this.logger?.warn('Failed to unsubscribe proof watcher', { key, err });
      }
    }
    this.inflightByKey.clear();
    this.logger?.info('ProofStateWatcherService stopped');
  }

  private runIfActive(work: () => Promise<void>): Promise<void> {
    return this.running ? work() : Promise.resolve();
  }

  async watchProof(mintUrl: string, secrets: string[]): Promise<void> {
    if (!this.running || secrets.length === 0) return;
    const targets = await this.sendOperationService.getProofObservationTargets({
      mintUrl,
      secrets,
    });
    if (this.running) await this.watchTargets(targets);
  }

  private watchTargets(targets: SendProofObservationTarget[]): Promise<void> {
    if (!this.running || targets.length === 0) return Promise.resolve();
    return this.trackSubscriptionTask(targets[0]!.mintUrl, this.acquireProofWatch(targets));
  }

  private trackSubscriptionTask(mintUrl: string, task: Promise<void>): Promise<void> {
    this.subscriptionTasks.set(task, mintUrl);
    void task.then(
      () => this.subscriptionTasks.delete(task),
      () => this.subscriptionTasks.delete(task),
    );
    return task;
  }

  private async acquireProofWatch(targets: SendProofObservationTarget[]): Promise<void> {
    const mintUrl = targets[0]!.mintUrl;
    const generation = this.mintGenerations.get(mintUrl);
    const current = () => this.running && this.mintGenerations.get(mintUrl) === generation;
    if (!(await this.mintService.isTrustedMint(mintUrl)) || !current()) return;
    const watchable = targets.filter(
      (target) =>
        target.state === 'inflight' &&
        !this.unsubscribeByKey.has(toKey(mintUrl, target.secret)) &&
        !this.acquiringKeys.has(toKey(mintUrl, target.secret)),
    );
    if (watchable.length === 0) return;
    const acquisition = Symbol('proof-watch-acquisition');
    for (const target of watchable) {
      const key = toKey(mintUrl, target.secret);
      this.acquiringKeys.set(key, acquisition);
      this.targetsByProofKey.set(key, target);
    }
    try {
      const { secretByYHex, yHexBySecret } = buildYHexMapsForSecrets(
        watchable.map((target) => target.secret),
      );
      const filters = [...secretByYHex.keys()];
      const { unsubscribe } = await this.subs.subscribe<ProofStateNotification>(
        mintUrl,
        'proof_state',
        filters,
        (payload) =>
          this.runIfActive(async () => {
            if (!current() || payload.state !== 'SPENT') return;
            const secret = secretByYHex.get(payload.Y);
            if (!secret) return;
            const key = toKey(mintUrl, secret);
            const target = this.targetsByProofKey.get(key);
            if (!target || this.inflightByKey.has(key)) return;
            this.inflightByKey.add(key);
            try {
              await this.sendOperationService.applyProofStateObservation(target.operationId, [
                secret,
              ]);
              if (current()) await this.stopWatching(key);
            } catch (err) {
              this.logger?.warn('Failed to apply Send proof observation', {
                operationId: target.operationId,
                mintUrl,
                err,
              });
            } finally {
              if (current()) this.inflightByKey.delete(key);
            }
          }),
      );
      const active = watchable.filter(
        (target) => this.targetsByProofKey.get(toKey(mintUrl, target.secret)) === target,
      );
      if (!current() || active.length === 0) {
        await unsubscribe();
        return;
      }
      let unsubscribing: Promise<void> | undefined;
      const remaining = new Set(active.map((target) => yHexBySecret.get(target.secret)!));
      const unsubscribeOnce = () =>
        (unsubscribing ??= this.trackSubscriptionTask(mintUrl, unsubscribe()));
      for (const target of active) {
        const key = toKey(mintUrl, target.secret);
        const y = yHexBySecret.get(target.secret)!;
        this.unsubscribeByKey.set(key, async () => {
          remaining.delete(y);
          if (remaining.size === 0) await unsubscribeOnce();
        });
      }
    } finally {
      for (const target of watchable) {
        const key = toKey(mintUrl, target.secret);
        if (this.acquiringKeys.get(key) === acquisition) this.acquiringKeys.delete(key);
      }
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

  private async stopWatching(key: ProofKey): Promise<void> {
    this.targetsByProofKey.delete(key);
    const unsubscribe = this.unsubscribeByKey.get(key);
    if (!unsubscribe) return;
    this.unsubscribeByKey.delete(key);
    try {
      await unsubscribe();
    } catch (err) {
      this.logger?.warn('Unsubscribe proof watcher failed', { key, err });
    }
  }

  async stopWatchingMint(mintUrl: string): Promise<void> {
    this.logger?.info('Stopping all proof watchers for mint', { mintUrl });
    const prefix = `${mintUrl}::`;
    this.mintGenerations.set(mintUrl, (this.mintGenerations.get(mintUrl) ?? 0) + 1);
    const cleanup: Promise<void>[] = [];
    for (const [task, mint] of this.subscriptionTasks) {
      if (mint === mintUrl) cleanup.push(task);
    }

    // Revoke targets before waiting for cleanup, including targets whose acquisition is pending.
    for (const [key, target] of this.targetsByProofKey) {
      if (target.mintUrl === mintUrl) this.targetsByProofKey.delete(key);
    }
    // A revoked acquisition no longer owns its keys: a later request may acquire them again, and the
    // revoked one releases its late subscription because its targets are gone.
    for (const key of this.acquiringKeys.keys()) {
      if (key.startsWith(prefix)) this.acquiringKeys.delete(key);
    }

    // Also clear inflight tracking for this mint
    for (const key of this.inflightByKey) {
      if (key.startsWith(prefix)) {
        this.inflightByKey.delete(key);
      }
    }

    for (const key of this.unsubscribeByKey.keys()) {
      if (key.startsWith(prefix)) cleanup.push(this.stopWatching(key));
    }
    await Promise.allSettled(cleanup);
    this.logger?.info('Stopped proof watchers for mint', { mintUrl });
  }
}
