import type { EventBus, CoreEvents } from '@core/events';
import type { MeltQuoteOperationInterest } from '@core/services/watchers/MeltQuoteWatcherService.ts';
import type { Logger } from '../../logging/Logger.ts';
import type { MeltOperationService } from '../../operations/melt/MeltOperationService.ts';
import type { MeltOperation, PendingMeltOperation } from '../../operations/melt/MeltOperation.ts';
import type { MeltMethod } from '../../operations/melt/MeltMethodHandler.ts';
import { isMintSwapQuiescentState } from '../../operations/mintSwap/MintSwapOperation.ts';
import { normalizeMintUrl } from '../../utils.ts';

type QuoteKey = string; // `${mintUrl}::${method}::${quoteId}`

interface OperationQuoteInterest {
  id: string;
  mintUrl: string;
  method: MeltMethod;
  quoteId: string;
}

interface OperationInterestRegistrar {
  registerOperationInterest(interest: MeltQuoteOperationInterest): void;
  removeOperationInterest(operationId: string): Promise<void>;
}

export interface MeltSettlementProcessorOptions {
  initializeExistingPendingOperationsOnStart?: boolean;
  interestRegistrar?: OperationInterestRegistrar;
}

function toKey(mintUrl: string, method: MeltMethod, quoteId: string): QuoteKey {
  return `${normalizeMintUrl(mintUrl)}::${method}::${quoteId}`;
}

function isPendingMeltOperation(operation: MeltOperation): operation is PendingMeltOperation {
  return operation.state === 'pending';
}

class MeltSettlementInterestRegistry {
  private readonly operationIdsByQuoteKey = new Map<QuoteKey, Set<string>>();
  private readonly quoteKeyByOperationId = new Map<string, QuoteKey>();
  private readonly operationById = new Map<string, OperationQuoteInterest>();

  add(operation: OperationQuoteInterest): boolean {
    const key = toKey(operation.mintUrl, operation.method, operation.quoteId);
    const existingKey = this.quoteKeyByOperationId.get(operation.id);
    if (existingKey === key) {
      this.operationById.set(operation.id, operation);
      return false;
    }

    if (existingKey) {
      this.remove(operation.id);
    }

    let operationIds = this.operationIdsByQuoteKey.get(key);
    if (!operationIds) {
      operationIds = new Set<string>();
      this.operationIdsByQuoteKey.set(key, operationIds);
    }

    operationIds.add(operation.id);
    this.quoteKeyByOperationId.set(operation.id, key);
    this.operationById.set(operation.id, operation);
    return true;
  }

  remove(operationId: string): boolean {
    const key = this.quoteKeyByOperationId.get(operationId);
    if (!key) {
      return false;
    }

    this.quoteKeyByOperationId.delete(operationId);
    this.operationById.delete(operationId);
    const operationIds = this.operationIdsByQuoteKey.get(key);
    operationIds?.delete(operationId);
    if (operationIds?.size === 0) {
      this.operationIdsByQuoteKey.delete(key);
    }
    return true;
  }

  get(operationId: string): OperationQuoteInterest | undefined {
    return this.operationById.get(operationId);
  }

  getOperationIds(mintUrl: string, method: MeltMethod, quoteId: string): string[] {
    return Array.from(this.operationIdsByQuoteKey.get(toKey(mintUrl, method, quoteId)) ?? []);
  }

  getAllOperationIds(): string[] {
    return Array.from(this.quoteKeyByOperationId.keys());
  }
}

export class MeltSettlementProcessor {
  private readonly meltOperations: MeltOperationService;
  private readonly bus: EventBus<CoreEvents>;
  private readonly logger?: Logger;
  private readonly options: Required<Omit<MeltSettlementProcessorOptions, 'interestRegistrar'>>;
  private readonly interestRegistrar?: OperationInterestRegistrar;

  private running = false;
  private started = false;
  private stopping?: Promise<void>;
  private offPending?: () => void;
  private offQuoteUpdated?: () => void;
  private offFinalized?: () => void;
  private offRolledBack?: () => void;
  private offMintSwapUpdated?: () => void;
  private readonly interests = new MeltSettlementInterestRegistry();
  private readonly inFlightOperationIds = new Set<string>();
  private readonly followUpChecks = new Set<string>();
  private readonly inFlightChecks = new Set<Promise<void>>();
  /** Interests whose last check was skipped because an active Mint Swap coordinates them. */
  private readonly awaitingParentStopIds = new Set<string>();

  constructor(
    meltOperations: MeltOperationService,
    bus: EventBus<CoreEvents>,
    logger?: Logger,
    options: MeltSettlementProcessorOptions = {},
  ) {
    this.meltOperations = meltOperations;
    this.bus = bus;
    this.logger = logger;
    this.options = {
      initializeExistingPendingOperationsOnStart:
        options.initializeExistingPendingOperationsOnStart ?? true,
    };
    this.interestRegistrar = options.interestRegistrar;
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.started || this.stopping) return;
    this.started = true;
    this.running = true;
    this.logger?.info('MeltSettlementProcessor started');

    this.offPending = this.bus.on('melt-op:pending', ({ operation }) => {
      if (isPendingMeltOperation(operation)) {
        this.registerOperationInterest(operation);
      }
    });

    this.offQuoteUpdated = this.bus.on('melt-quote:updated', ({ mintUrl, method, quoteId }) => {
      for (const operationId of this.interests.getOperationIds(mintUrl, method, quoteId)) {
        this.checkInterestedOperation(operationId);
      }
    });

    this.offFinalized = this.bus.on('melt-op:finalized', async ({ operationId }) => {
      await this.removeOperationInterest(operationId);
    });

    this.offRolledBack = this.bus.on('melt-op:rolled-back', async ({ operationId }) => {
      await this.removeOperationInterest(operationId);
    });

    // A stopped parent emits no child or quote event, so recheck the children it was coordinating.
    this.offMintSwapUpdated = this.bus.on('mint-swap:updated', ({ state }) => {
      if (!isMintSwapQuiescentState(state)) return;
      for (const operationId of this.awaitingParentStopIds) {
        this.checkInterestedOperation(operationId);
      }
    });

    if (this.options.initializeExistingPendingOperationsOnStart) {
      await this.initializeExistingPendingOperations();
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
    const unsubscribe = (off: (() => void) | undefined) => {
      try {
        off?.();
      } catch {
        // ignore unsubscribe failures
      }
    };
    unsubscribe(this.offPending);
    unsubscribe(this.offQuoteUpdated);
    unsubscribe(this.offFinalized);
    unsubscribe(this.offRolledBack);
    unsubscribe(this.offMintSwapUpdated);
    this.offPending = undefined;
    this.offQuoteUpdated = undefined;
    this.offFinalized = undefined;
    this.offRolledBack = undefined;
    this.offMintSwapUpdated = undefined;

    while (this.inFlightChecks.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightChecks));
    }

    const operationIds = this.interests.getAllOperationIds();
    await Promise.all(operationIds.map((operationId) => this.removeOperationInterest(operationId)));
    this.inFlightOperationIds.clear();
    this.followUpChecks.clear();
    this.awaitingParentStopIds.clear();
    this.logger?.info('MeltSettlementProcessor stopped');
  }

  private async initializeExistingPendingOperations(): Promise<void> {
    try {
      const operations = await this.meltOperations.getPendingOperations();
      if (!this.running) {
        return;
      }

      for (const operation of operations) {
        if (!this.running) {
          return;
        }
        if (isPendingMeltOperation(operation)) {
          this.registerOperationInterest(operation);
        }
      }
    } catch (err) {
      this.logger?.warn('Failed to initialize pending melt settlement interest', { err });
    }
  }

  private registerOperationInterest(operation: PendingMeltOperation): void {
    if (!this.running) {
      return;
    }

    // Children of an active Mint Swap stay tracked so they resume when the parent stops.
    const mintUrl = normalizeMintUrl(operation.mintUrl);
    const operationInterest = {
      id: operation.id,
      mintUrl,
      method: operation.method,
      quoteId: operation.quoteId,
    };
    const added = this.interests.add(operationInterest);

    if (added) {
      this.logger?.debug('Registered melt settlement interest', {
        operationId: operation.id,
        mintUrl,
        method: operation.method,
        quoteId: operation.quoteId,
      });
    }

    // Registering declares interest immediately. The watcher owns setup and its failures;
    // cached-evidence progression does not wait for trust checks or subscription acquisition.
    this.registerOperationWatchInterest(operationInterest);

    this.checkInterestedOperation(operation.id);
  }

  private async removeOperationInterest(operationId: string): Promise<void> {
    const removed = this.interests.remove(operationId);
    if (!removed) {
      return;
    }

    this.followUpChecks.delete(operationId);
    this.awaitingParentStopIds.delete(operationId);
    this.logger?.debug('Removed melt settlement interest', { operationId });

    if (this.interestRegistrar) {
      await this.removeOperationWatchInterest(this.interestRegistrar, operationId);
    }
  }

  private registerOperationWatchInterest(operation: OperationQuoteInterest): void {
    try {
      this.interestRegistrar?.registerOperationInterest({
        operationId: operation.id,
        mintUrl: operation.mintUrl,
        method: operation.method,
        quoteId: operation.quoteId,
      });
    } catch (err) {
      this.logger?.warn('Failed to register melt quote operation watch interest', {
        operationId: operation.id,
        mintUrl: operation.mintUrl,
        method: operation.method,
        quoteId: operation.quoteId,
        err,
      });
    }
  }

  private async removeOperationWatchInterest(
    registrar: OperationInterestRegistrar,
    operationId: string,
  ): Promise<void> {
    try {
      await registrar.removeOperationInterest(operationId);
    } catch (err) {
      this.logger?.warn('Failed to remove melt quote operation watch interest', {
        operationId,
        err,
      });
    }
  }

  // The publisher may hold the operation lock. Only stop() waits for admitted checks.
  private checkInterestedOperation(operationId: string): void {
    if (!this.running || !this.interests.get(operationId)) return;
    if (this.inFlightOperationIds.has(operationId)) {
      this.followUpChecks.add(operationId);
      return;
    }

    const check = this.runOperationCheckLoop(operationId);
    this.inFlightChecks.add(check);
    void check.finally(() => this.inFlightChecks.delete(check));
  }

  private async runOperationCheckLoop(operationId: string): Promise<void> {
    this.inFlightOperationIds.add(operationId);
    try {
      do {
        const interest = this.interests.get(operationId);
        if (!interest) return;
        try {
          // Mark before reading the parent so a parent stop committed during the read rechecks it.
          this.awaitingParentStopIds.add(operationId);
          if (await this.meltOperations.canResolve(operationId)) {
            this.awaitingParentStopIds.delete(operationId);
            await this.meltOperations.advancePendingOperation(operationId);
          }
        } catch (err) {
          this.logger?.warn('Failed to settle pending melt operation', {
            operationId,
            mintUrl: interest.mintUrl,
            method: interest.method,
            quoteId: interest.quoteId,
            err,
          });
        }
      } while (this.followUpChecks.delete(operationId));
    } finally {
      this.inFlightOperationIds.delete(operationId);
    }
  }
}
