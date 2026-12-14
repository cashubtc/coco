import type { Token } from '@cashu/cashu-ts';
import type { HistoryEntry, OperationHistoryEntry } from '@core/models/History';
import {
  projectBatchMintOperation,
  projectMeltOperation,
  projectMintOperation,
  projectReceiveOperation,
  projectSendOperation,
} from '@core/models/History';
import type { SendOperation } from '@core/operations/send/SendOperation';
import type { EventBus } from '../events/EventBus';
import type { CoreEvents } from '../events/types';
import type { HistoryProjectionRepository } from '../repositories';

export class HistoryService {
  constructor(
    private readonly historyRepository: HistoryProjectionRepository,
    private readonly eventBus: EventBus<CoreEvents>,
  ) {
    for (const event of ['send:prepared', 'send:finalized', 'send:rolled-back'] as const) {
      eventBus.on(event, ({ mintUrl, operation }) => {
        this.emitProjectedEntry(mintUrl, projectSendOperation(operation));
      });
    }
    eventBus.on('send:pending', ({ mintUrl, operation, token }) => {
      this.emitProjectedEntry(mintUrl, projectSendOperation(this.withSendToken(operation, token)));
    });

    for (const event of [
      'melt-op:prepared',
      'melt-op:pending',
      'melt-op:finalized',
      'melt-op:rolled-back',
    ] as const) {
      eventBus.on(event, ({ mintUrl, operation }) => {
        this.emitProjectedEntry(mintUrl, projectMeltOperation(operation));
      });
    }

    for (const event of [
      'mint-op:pending',
      'mint-op:executing',
      'mint-op:finalized',
      'mint-op:failed',
    ] as const) {
      eventBus.on(event, ({ mintUrl, operation }) => {
        this.emitProjectedEntry(mintUrl, projectMintOperation(operation));
      });
    }

    // Each Batch Mint Member is its own mint history entry sharing the batch's outcome.
    for (const event of [
      'batch-mint-op:executing',
      'batch-mint-op:finalized',
      'batch-mint-op:failed',
    ] as const) {
      eventBus.on(event, ({ mintUrl, operation }) => {
        for (const entry of projectBatchMintOperation(operation)) {
          this.emitProjectedEntry(mintUrl, entry);
        }
      });
    }

    for (const event of ['receive-op:finalized', 'receive-op:rolled-back'] as const) {
      eventBus.on(event, ({ mintUrl, operation }) => {
        this.emitProjectedEntry(mintUrl, projectReceiveOperation(operation));
      });
    }
  }

  async getPaginatedHistory(offset = 0, limit = 25): Promise<HistoryEntry[]> {
    return this.historyRepository.getPaginatedHistoryEntries(limit, offset);
  }

  async getHistoryEntryById(id: string): Promise<HistoryEntry | null> {
    return this.historyRepository.getHistoryEntryById(id);
  }

  private emitProjectedEntry(mintUrl: string, entry: OperationHistoryEntry | null): void {
    if (entry) this.eventBus.emit('history:updated', { mintUrl, entry });
  }

  private withSendToken(operation: SendOperation, token: Token): SendOperation {
    if (operation.state === 'pending' || operation.state === 'finalized') {
      return { ...operation, token } as SendOperation;
    }
    return operation;
  }
}
