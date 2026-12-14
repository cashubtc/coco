import type { Token } from '@cashu/cashu-ts';
import type {
  FinalizedReceiveOperation,
  PreparedReceiveOperation,
  ReceiveOperation,
} from '../operations/receive/ReceiveOperation';
import type { ReceiveOperationService } from '../operations/receive/ReceiveOperationService';
import { assertPreparedForExecute } from '../operations/ExecuteCommand.ts';
import { OperationNotFoundError, OperationStateError } from '../models/Error.ts';

export interface PrepareReceiveInput {
  /** Token to receive, either encoded or already decoded. */
  token: Token | string;
}

export interface ReceiveRecoveryApi {
  /** Runs the startup-style recovery sweep for receive operations. */
  run(): Promise<void>;
  /** Returns true while a recovery sweep is running. */
  inProgress(): boolean;
}

export interface ReceiveDiagnosticsApi {
  /** Returns true while an operation is currently locked by the service. */
  isLocked(operationId: string): boolean;
}

/**
 * Operation-oriented API for receive workflows.
 *
 * This API exposes receiving as an explicit lifecycle so callers can inspect,
 * resume, and cancel operations instead of relying only on a one-shot receive
 * call.
 */
export class ReceiveOpsApi {
  /** Recovery helpers for receive operations. */
  readonly recovery: ReceiveRecoveryApi = {
    run: async () => this.receiveOperationService.recoverPendingOperations(),
    inProgress: () => this.receiveOperationService.isRecoveryInProgress(),
  };

  /** Lightweight diagnostics for receive operations. */
  readonly diagnostics: ReceiveDiagnosticsApi = {
    isLocked: (operationId: string) => this.receiveOperationService.isOperationLocked(operationId),
  };

  constructor(private readonly receiveOperationService: ReceiveOperationService) {}

  /**
   * Decodes and validates a token, then prepares a receive operation without
   * executing it. Each P2PK proof must have a supported spending path available now.
   * For paths requiring one signature, Coco tries the original keys first, then any
   * refund keys after locktime expiry. After expiry a proof with no refund condition
   * can be received without a signature. The mint determines when locktime expires.
   * Preparation persists witnesses for replay during execution and recovery.
   */
  async prepare(input: PrepareReceiveInput): Promise<PreparedReceiveOperation> {
    const initOp = await this.receiveOperationService.init(input.token);
    return this.receiveOperationService.prepare(initOp);
  }

  /**
   * Executes a prepared receive operation.
   *
   * Accepts either a prepared operation object or its ID. The latest operation
   * state is always reloaded before execution.
   *
   * A Receive whose saved outputs use a keyset that stored mint metadata marks inactive is
   * refused before submission with `OutputKeysetInactiveError`, leaving the operation `prepared`
   * and cancellable. Cancel it and prepare a new Receive to claim the token on an active keyset.
   */
  async execute(operationOrId: ReceiveOperation | string): Promise<FinalizedReceiveOperation> {
    const operation = await this.resolveOperation(operationOrId);
    assertPreparedForExecute('receive', operation);

    return this.receiveOperationService.execute(operation);
  }

  /** Returns a receive operation by ID, or `null` when it does not exist. */
  async get(operationId: string): Promise<ReceiveOperation | null> {
    return this.receiveOperationService.getOperation(operationId);
  }

  /** Lists receive operations that are prepared and ready to execute or cancel. */
  async listPrepared(): Promise<PreparedReceiveOperation[]> {
    return this.receiveOperationService.getPreparedOperations();
  }

  /** Lists receive operations that are currently in flight. */
  async listInFlight(): Promise<ReceiveOperation[]> {
    return this.receiveOperationService.getPendingOperations();
  }

  /**
   * Re-checks a receive operation and returns its latest persisted state.
   *
   * Executing operations are actively recovered before the updated operation is
   * returned.
   */
  async refresh(operationId: string): Promise<ReceiveOperation> {
    const operation = await this.requireOperation(operationId);
    if (operation.state === 'executing') {
      await this.receiveOperationService.recoverExecutingOperation(operation);
      return this.requireOperation(operationId);
    }

    return operation;
  }

  /**
   * Cancels a receive operation that has not completed yet.
   *
   * Only `init` and `prepared` receive operations can be cancelled.
   */
  async cancel(operationId: string, reason?: string): Promise<void> {
    const operation = await this.requireOperation(operationId);
    if (operation.state !== 'init' && operation.state !== 'prepared') {
      throw new OperationStateError(
        {
          operationType: 'receive',
          operationId: operation.id,
          state: operation.state,
          expectedStates: ['init', 'prepared'],
        },
        `Cannot cancel operation in state '${operation.state}'. Expected 'init' or 'prepared'.`,
      );
    }

    await this.receiveOperationService.rollback(operation.id, reason);
  }

  private async resolveOperation(
    operationOrId: ReceiveOperation | string,
  ): Promise<ReceiveOperation> {
    if (typeof operationOrId === 'string') {
      return this.requireOperation(operationOrId);
    }

    return this.requireOperation(operationOrId.id);
  }

  private async requireOperation(operationId: string): Promise<ReceiveOperation> {
    const operation = await this.receiveOperationService.getOperation(operationId);
    if (!operation) {
      throw new OperationNotFoundError('receive', operationId);
    }

    return operation;
  }
}
