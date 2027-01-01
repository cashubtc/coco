import { selectActiveOutputKeyset } from '@core/proofs/KeysetSelection.ts';
import { MintScopedLock } from '../MintScopedLock.ts';
import type { InitReceiveOperation, RolledBackReceiveOperation } from './ReceiveOperation.ts';
import type { ReceiveOperationServiceDependencies } from './ReceiveOperationService.ts';
import type { PrepareReceiveInput, PrepareReceiveResult } from './ReceiveTransitionTypes.ts';

type Dependencies = Pick<
  ReceiveOperationServiceDependencies,
  'mintMetadataRefresh' | 'loadSeed' | 'mintScopedLock' | 'eventBus'
>;

/** Both coordinators load keys and seed before opening their own wallet transaction. */
export class ReceivePreparation {
  private readonly lock: MintScopedLock;

  constructor(private readonly deps: Dependencies) {
    this.lock = deps.mintScopedLock ?? new MintScopedLock();
  }

  async withInput<T>(
    operation: InitReceiveOperation,
    commit: (input: PrepareReceiveInput) => Promise<T>,
  ): Promise<T> {
    const metadata = await this.deps.mintMetadataRefresh.refreshAndCommitIfStale(operation.mintUrl);
    const activeKeys = selectActiveOutputKeyset(
      operation.mintUrl,
      operation.unit,
      metadata.keysets,
      { allowV3: true },
    );
    const seed = await this.deps.loadSeed();
    const release = await this.lock.acquire(operation.mintUrl);
    try {
      return await commit({ operation, activeKeys, seed, updatedAt: Date.now() });
    } finally {
      release();
    }
  }

  publishRollback(operation: RolledBackReceiveOperation): void {
    this.deps.eventBus.emit('receive-op:rolled-back', {
      mintUrl: operation.mintUrl,
      operationId: operation.id,
      operation,
    });
  }

  publish({ operation, counter }: PrepareReceiveResult): void {
    this.deps.eventBus.emit('counter:updated', counter);
    this.deps.eventBus.emit('receive-op:prepared', {
      mintUrl: operation.mintUrl,
      operationId: operation.id,
      operation,
    });
  }
}
