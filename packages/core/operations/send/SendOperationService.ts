import {
  OutputData,
  isBlsKeyset,
  type OutputDataCreator,
  type Proof,
  type Token,
  type ProofState as CashuProofState,
} from '@cashu/cashu-ts';
import { bearerTokenProof } from '@core/tokens/BearerToken.ts';
import type { MintService } from '@core/services/MintService.ts';
import type { ProofQueries } from '@core/proofs/ProofQueries.ts';
import {
  assertSubmittableOutputKeysets,
  createKeyChain,
  getOutputKeysetIds,
  selectActiveOutputKeyset,
} from '@core/proofs/KeysetSelection.ts';
import { feeCoveredSendAmount } from '@core/proofs/ProofSelection.ts';
import type { MintMetadata } from '@core/mints/MintMetadata.ts';
import {
  applySendResult,
  beginSendExecution,
  claimSendReclaim,
  cancelPreparedSend,
  executeExactSend,
  failSendExecution,
  claimSendRecovery,
  cleanupLegacySendInit,
  cleanupOrphanedSendReservations,
  recoverLegacyExactSend,
  abandonSendReclaim,
  beginSendReclaim,
  completePendingSend,
  completeSendReclaim,
  prepareSend,
} from './SendTransitions.ts';

import type {
  ApplySendResult,
  CancelPreparedSendResult,
  ExecuteExactSendResult,
  CompletePendingSendInput,
  CompletePendingSendResult,
  CompleteSendReclaimResult,
  FailSendExecutionResult,
  PrepareSendResult,
  SwapTransportRequest,
} from './SendTransitionTypes.ts';

import type { CoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import {
  createSendOperation,
  isLegacyTokenlessP2pkSend,
  getSendProofSecrets,
  type SendOperation,
  type InitSendOperation,
  type PreparedSendOperation,
  type ExecutingSendOperation,
  type PendingSendOperation,
  type RollingBackSendOperation,
  type CreateSendOperationOptions,
} from './SendOperation';
import type { SendMethod, SendMethodData } from './SendMethodHandler';
import { SendHandlerProvider } from '../../infra/handlers/send/SendHandlerProvider';
import type { EventBus } from '../../events/EventBus';
import type { CoreEvents } from '../../events/types';
import type { Logger } from '../../logging/Logger';
import {
  generateSubId,
  getProofStateInputsFromSerializedOutputs,
  getSecretsFromSerializedOutputData,
  mapProofToCoreProof,
  normalizeMintUrl,
} from '../../utils';
import {
  MintOperationError,
  UnknownMintError,
  OutputKeysetInactiveError,
  ProofValidationError,
  OperationInProgressError,
  SendOperationConflictError,
} from '../../models/Error';
import { MintScopedLock } from '../MintScopedLock';
import { OperationIdLock } from '../OperationIdLock';
import { normalizeUnitAmount, type UnitAmount } from '../../amounts.ts';
import type { SendOperationQueries } from './SendOperationQueries.ts';
import type { SendRemote, SendRemoteSession } from './SendRemote.ts';
import { signSendSwap } from './SendSwap.ts';
import { canCompleteWithInput, sameProofSet, sendOutputPolicy } from './SendValidation.ts';

// SDK, storage and transport errors can echo private request material. Keep legacy diagnostics
// for established flows, and expose only a category or mint code for v3.
function sendErrorDetail(operation: SendOperation, error: unknown): string {
  if (
    (operation.state !== 'init' &&
      (operation.outputData?.witnesses ||
        getOutputKeysetIds(operation.outputData, operation.reclaimData?.outputData).some(
          isBlsKeyset,
        ))) ||
    ('token' in operation && operation.token?.proofs.some(({ id }) => isBlsKeyset(id)))
  )
    return error instanceof MintOperationError ? `Mint error ${error.code}` : 'Send failed';
  return error instanceof Error ? error.message : String(error);
}

/** Informational observation target; applying evidence always rechecks the persisted Send. */
export interface SendProofObservationTarget {
  operationId: string;
  mintUrl: string;
  unit: string;
  id: string;
  secret: string;
  state: 'inflight' | 'spent';
}

/** Why an interrupted reclaim was left as it is. */
type UnresolvedReclaimReason =
  | 'token_proofs_missing'
  | 'no_stored_request'
  | 'method_without_reclaim'
  | 'proof_states_incomplete'
  | 'token_proofs_unsettled'
  | 'request_not_replayed'
  | 'outputs_partly_restored';

const UNRESOLVED_RECLAIM_DETAIL: Record<UnresolvedReclaimReason, string> = {
  token_proofs_missing: 'token proof metadata is missing',
  no_stored_request: 'no stored reclaim request and insufficient evidence to restart it',
  method_without_reclaim: 'the send method has no reclaim',
  proof_states_incomplete: 'proof-state response was incomplete',
  token_proofs_unsettled: 'token proofs are pending or only partly spent',
  request_not_replayed: 'token proofs are unspent and the rejected request was not sent again',
  outputs_partly_restored: 'reclaim outputs were only partly restored',
};

interface SendReclaimSubmission {
  status: 'submit';
  operation: RollingBackSendOperation;
  inputProofs: Proof[];
  remote: SendRemoteSession;
}

type SendReclaimOutcome =
  | { status: 'rolled_back'; result: CompleteSendReclaimResult }
  | { status: 'claimed'; result: CompletePendingSendResult }
  | { status: 'unresolved'; reason: UnresolvedReclaimReason };

// Explicit request-validation rejections from NUT error_codes.md. Unknown errors
// do not establish non-effect and must retain the request for recovery.
const DEFINITIVE_SWAP_MINT_ERROR_CODES = new Set([
  10001, 11005, 11007, 11008, 11009, 11010, 11014, 11015, 12001, 12002, 12003,
]);

type SwapExecutionOutcome =
  | { status: 'PENDING'; result: ApplySendResult }
  | { status: 'FAILED'; result: FailSendExecutionResult; error: MintOperationError };

export interface SendOperationServiceDependencies {
  operationQueries: SendOperationQueries;
  proofQueries: ProofQueries;
  transactionRunner: CoreTransactionRunner;
  mintQueries: { isTrustedMint(mintUrl: string): Promise<boolean> };
  mintMetadataRefresh: Pick<MintService, 'refreshAndCommitIfStale'>;
  remote: SendRemote;
  loadSeed: () => Promise<Uint8Array>;
  eventBus: Pick<EventBus<CoreEvents>, 'emit'>;
  handlerProvider: SendHandlerProvider;
  outputDataCreator?: OutputDataCreator;
  logger?: Logger;
  mintScopedLock?: MintScopedLock;
}

/** Options applied before a Send's amount and proof plan are committed. */
export interface PrepareSendOptions {
  /**
   * Treat the requested amount as the receiver's net target after redemption input fees.
   * Defaults to false (face value). The prepared amount is gross outgoing value; its fee
   * remains the separate payer-side preparation cost. Applies to unlocked and P2PK sends.
   */
  coverReceiverFees?: boolean;
}

/**
 * Options applied when a prepared send operation is executed.
 */
export interface ExecuteSendOptions {
  /** Optional memo to persist on the shareable token. Whitespace-only memos are ignored. */
  memo?: string;
}

/**
 * Service that manages send operations as sagas.
 *
 * This service provides crash recovery and rollback capabilities for send operations
 * by breaking them into discrete steps: init → prepare → execute → finalize/rollback.
 */
export class SendOperationService {
  private readonly operationQueries: SendOperationQueries;
  private readonly proofQueries: ProofQueries;
  private readonly transactionRunner: CoreTransactionRunner;
  private readonly mintQueries: SendOperationServiceDependencies['mintQueries'];
  private readonly mintMetadataRefresh: Pick<MintService, 'refreshAndCommitIfStale'>;
  private readonly remote: SendRemote;
  private readonly loadSeed: () => Promise<Uint8Array>;
  private readonly eventBus: Pick<EventBus<CoreEvents>, 'emit'>;
  private readonly handlerProvider: SendHandlerProvider;
  private readonly logger?: Logger;
  private readonly outputDataCreator: OutputDataCreator;

  /** In-memory lock to prevent concurrent operations on the same operation ID */
  private readonly operationIdLock = new OperationIdLock();
  /** Lock for the global recovery process */
  private recoveryLock: Promise<void> | null = null;
  /** In-memory lock to serialize proof selection/reservation per mint */
  private readonly mintScopedLock: MintScopedLock;

  constructor(dependencies: SendOperationServiceDependencies) {
    this.operationQueries = dependencies.operationQueries;
    this.proofQueries = dependencies.proofQueries;
    this.transactionRunner = dependencies.transactionRunner;
    this.mintQueries = dependencies.mintQueries;
    this.mintMetadataRefresh = dependencies.mintMetadataRefresh;
    this.remote = dependencies.remote;
    this.loadSeed = dependencies.loadSeed;
    this.eventBus = dependencies.eventBus;
    this.handlerProvider = dependencies.handlerProvider;
    this.logger = dependencies.logger;
    this.outputDataCreator = dependencies.outputDataCreator ?? OutputData;
    this.mintScopedLock = dependencies.mintScopedLock ?? new MintScopedLock();
  }

  /**
   * Acquire a lock for an operation.
   * Returns a release function that must be called when the operation completes.
   * Throws if the operation is already locked.
   */
  private async acquireOperationLock(operationId: string): Promise<() => void> {
    return this.operationIdLock.acquire(operationId);
  }

  /**
   * Check if an operation is currently locked.
   */
  isOperationLocked(operationId: string): boolean {
    return this.operationIdLock.isLocked(operationId);
  }

  /**
   * Check if recovery is currently in progress.
   */
  isRecoveryInProgress(): boolean {
    return this.recoveryLock !== null;
  }

  /**
   * Create a new send operation.
   * This is the entry point for the saga.
   */
  async init<M extends SendMethod = 'default'>(
    mintUrl: string,
    amount: UnitAmount,
    options: CreateSendOperationOptions<M> = {
      method: 'default' as M,
      methodData: {} as SendMethodData<M>,
    },
  ): Promise<InitSendOperation> {
    mintUrl = normalizeMintUrl(mintUrl);
    const parsed = normalizeUnitAmount(amount);
    const trusted = await this.mintQueries.isTrustedMint(mintUrl);
    if (!trusted) {
      throw new UnknownMintError(`Mint ${mintUrl} is not trusted`);
    }

    if (parsed.amount.isZero()) {
      throw new ProofValidationError('Amount must be a positive number');
    }

    const id = generateSubId();
    const operation = createSendOperation(id, mintUrl, parsed, options);

    this.logger?.debug('Send operation initialized in memory', {
      operationId: id,
      mintUrl,
      amount: parsed.amount,
      unit: parsed.unit,
      method: options.method,
    });

    return operation;
  }

  /**
   * Prepare the operation by reserving proofs and creating outputs.
   * After this step, the operation can be executed or rolled back.
   *
   * Throws if the operation is already in progress.
   */
  async prepare(
    operation: InitSendOperation,
    options: PrepareSendOptions = {},
  ): Promise<PreparedSendOperation> {
    const releaseLock = await this.acquireOperationLock(operation.id);
    let result: PrepareSendResult;
    try {
      const releaseMintLock = await this.mintScopedLock.acquire(operation.mintUrl);
      try {
        const handler = this.handlerProvider.get(operation.method);
        if (!(await this.mintQueries.isTrustedMint(operation.mintUrl))) {
          throw new UnknownMintError(`Mint ${operation.mintUrl} is not trusted`);
        }
        const metadata = await this.mintMetadataRefresh.refreshAndCommitIfStale(operation.mintUrl);
        const keys = selectActiveOutputKeyset(
          operation.mintUrl,
          operation.unit,
          metadata.keysets,
          sendOutputPolicy(operation.method),
        );
        const seed = await this.loadSeed();
        const receiverAmount = options.coverReceiverFees ? operation.amount : undefined;
        // P2PK outputs are randomized in preflight. Unlocked Sends defer fee planning until
        // authoritative selection determines that existing proofs cannot be sent directly.
        const plannedOperation =
          receiverAmount && operation.method === 'p2pk'
            ? {
                ...operation,
                amount: feeCoveredSendAmount(
                  receiverAmount,
                  keys,
                  createKeyChain(operation.mintUrl, operation.unit, metadata.keysets),
                ),
              }
            : operation;
        const plan = handler.prepare({
          operation: plannedOperation,
          activeKeys: keys,
          mintInfo: metadata.mint.mintInfo,
          outputDataCreator: this.outputDataCreator,
        });
        const updatedAt = Date.now();
        result = await this.transactionRunner.run((tx) =>
          tx.perform(prepareSend, {
            operation: { ...plannedOperation, updatedAt },
            activeKeys: keys,
            seed,
            ...plan,
            receiverAmount,
          }),
        );
      } finally {
        releaseMintLock();
      }
    } finally {
      releaseLock();
    }
    this.publishPrepared(result);
    return result.operation;
  }

  /**
   * Execute the prepared operation.
   * Performs the swap (if needed) and creates the token.
   * If a memo is provided, trims it and persists it on the token before saving the
   * pending operation. Whitespace-only memos are omitted.
   *
   * Swap execution commits the exact request before contacting the mint and applies a successful
   * response in a second atomic transition. Ambiguous outcomes remain executing for recovery.
   * Throws if the operation is already in progress.
   */
  async execute(
    operation: PreparedSendOperation,
    options?: ExecuteSendOptions,
  ): Promise<{ operation: PendingSendOperation; token: Token }> {
    const current = await this.operationQueries.getById(operation.id);
    if (!current) {
      throw new SendOperationConflictError(
        operation.id,
        `Send operation ${operation.id} not found`,
      );
    }
    if (current.state !== 'prepared' && !(current.state === 'pending' && !current.needsSwap)) {
      throw new SendOperationConflictError(
        operation.id,
        `Cannot execute Send operation in state ${current.state}`,
      );
    }
    return current.needsSwap
      ? this.executePreparedSwap(current.id, options)
      : this.executeExactMatch(current.id, options?.memo);
  }

  private async executePreparedSwap(
    operationId: string,
    options?: ExecuteSendOptions,
  ): Promise<{ operation: PendingSendOperation; token: Token }> {
    const releaseLock = await this.acquireOperationLock(operationId);
    let outcome: SwapExecutionOutcome | undefined;
    try {
      const current = await this.operationQueries.getById(operationId);
      if (!current) {
        throw new Error(`Operation ${operationId} not found`);
      }
      if (current.state !== 'prepared') {
        throw new SendOperationConflictError(
          operationId,
          `Cannot execute Send operation in state ${current.state}`,
        );
      }

      outcome = await this.executeSwap(current, options);
    } finally {
      releaseLock();
    }

    if (!outcome) {
      throw new Error(`Send operation ${operationId} did not produce a pending result`);
    }
    if (outcome.status === 'FAILED') {
      this.publishFailedSwap(outcome.result);
      throw outcome.error;
    }
    this.publishAppliedSwap(outcome.result);
    return { operation: outcome.result.operation, token: outcome.result.operation.token! };
  }

  private async executeSwap(
    operation: PreparedSendOperation,
    options?: ExecuteSendOptions,
  ): Promise<SwapExecutionOutcome> {
    if (!operation.outputData) {
      throw new Error('Missing output data for swap operation');
    }
    const metadata = await this.mintMetadataRefresh.refreshAndCommitIfStale(operation.mintUrl);
    assertSubmittableOutputKeysets(
      'send',
      operation.id,
      operation.mintUrl,
      metadata.keysets,
      operation.unit,
      sendOutputPolicy(operation.method),
      operation.outputData,
    );
    const remote = this.remote.open(metadata, operation.unit);
    const executingInput = {
      operationId: operation.id,
      memo: options?.memo ? this.normalizeMemo(options.memo) : undefined,
      // Legacy-only mints need no extra proof read before execution.
      authorization: metadata.keysets.some(({ id }) => isBlsKeyset(id))
        ? await signSendSwap(
            operation,
            await this.proofQueries.getProofsBySecrets(
              operation.mintUrl,
              operation.inputProofSecrets,
            ),
          )
        : undefined,
      updatedAt: Date.now(),
    };
    const begun = await this.transactionRunner.run((tx) =>
      tx.perform(beginSendExecution, executingInput),
    );
    return this.submitPersistedSwap(begun.operation, begun.request, remote, 'initial');
  }

  private async submitPersistedSwap(
    operation: ExecutingSendOperation,
    request: SwapTransportRequest,
    remote: SendRemoteSession,
    submission: 'initial' | 'replay',
  ): Promise<SwapExecutionOutcome> {
    let result: Awaited<ReturnType<SendRemoteSession['swap']>>;
    try {
      result = await remote.swap(request);
    } catch (error) {
      // A rejected replay cannot rule out an earlier submission still completing.
      if (submission === 'replay' || !this.isDefinitiveSwapFailure(error)) {
        throw error;
      }
      const updatedAt = Date.now();
      const failed = await this.transactionRunner.run((tx) =>
        tx.perform(failSendExecution, {
          expected: operation,
          operationId: operation.id,
          expectedRevision: operation.revision ?? 0,
          updatedAt,
          error: sendErrorDetail(operation, error),
        }),
      );
      return { status: 'FAILED', result: failed, error };
    }
    const keepProofs = mapProofToCoreProof(request.mintUrl, 'ready', result.keep, {
      unit: request.unit,
      createdByOperationId: operation.id,
    });
    const sendProofs = mapProofToCoreProof(request.mintUrl, 'inflight', result.send, {
      unit: request.unit,
      createdByOperationId: operation.id,
    });
    const token: Token = {
      mint: request.mintUrl,
      proofs: result.send.map(bearerTokenProof),
      unit: request.unit,
      ...(operation.executionMemo ? { memo: operation.executionMemo } : {}),
    };

    const appliedAt = Date.now();
    const applied = await this.transactionRunner.run((tx) =>
      tx.perform(applySendResult, {
        expected: operation,
        operationId: operation.id,
        updatedAt: appliedAt,
        keepProofs,
        sendProofs,
        token,
      }),
    );
    return { status: 'PENDING', result: applied };
  }

  private async executeExactMatch(
    operationId: string,
    memo?: string,
  ): Promise<{ operation: PendingSendOperation; token: Token }> {
    const releaseLock = await this.acquireOperationLock(operationId);
    let result: ExecuteExactSendResult;
    try {
      const updatedAt = Date.now();
      result = await this.transactionRunner.run((tx) =>
        tx.perform(executeExactSend, {
          operationId,
          updatedAt,
          memo,
        }),
      );
    } finally {
      releaseLock();
    }

    if (result.changed) {
      // Publish pending before proof events can trigger watcher finalization.
      this.eventBus.emit('send:pending', {
        mintUrl: result.operation.mintUrl,
        operationId: result.operation.id,
        operation: result.operation,
        token: result.token,
      });
      this.eventBus.emit('proofs:state-changed', {
        mintUrl: result.operation.mintUrl,
        secrets: result.operation.inputProofSecrets,
        state: 'inflight',
      });
    }

    this.logger?.info('Exact-match Send operation executed', {
      operationId,
      proofCount: result.token.proofs.length,
      changed: result.changed,
    });
    return result;
  }

  /**
   * High-level send method that orchestrates init → prepare → execute.
   * This is the main entry point for consumers.
   */
  async send(mintUrl: string, amount: UnitAmount): Promise<Token> {
    const initOp = await this.init(mintUrl, amount);
    const preparedOp = await this.prepare(initOp);
    try {
      const { token } = await this.execute(preparedOp);
      return token;
    } catch (error) {
      if (error instanceof OutputKeysetInactiveError) {
        await this.rollback(preparedOp.id, error.message).catch(() => {});
      }
      throw error;
    }
  }

  /**
   * Finalize a pending operation after its proofs have been spent.
   * This method is idempotent - calling it on an already finalized operation is a no-op.
   * If the operation was rolled back, finalization is skipped (rollback takes precedence).
   * Throws if the operation is already in progress.
   */
  async finalize(operationId: string): Promise<void> {
    const operation = await this.operationQueries.getById(operationId);
    if (!operation) throw new Error(`Operation ${operationId} not found`);
    return this.completePersistedSend(operationId);
  }

  private async completePersistedSend(operationId: string): Promise<void> {
    let releaseLock: (() => void) | undefined;
    let result: CompletePendingSendResult | undefined;
    try {
      try {
        releaseLock = await this.acquireOperationLock(operationId);
      } catch (error) {
        if (!(error instanceof OperationInProgressError)) {
          throw error;
        }

        await this.operationIdLock.waitForUnlock(operationId);

        const latest = await this.operationQueries.getById(operationId);
        if (!latest) {
          throw new Error(`Operation ${operationId} not found`);
        }

        if (latest.state === 'finalized') {
          this.logger?.debug('Operation finalized while waiting for lock', { operationId });
          return;
        }

        if (latest.state === 'rolled_back' || latest.state === 'rolling_back') {
          this.logger?.debug('Operation rolled back while waiting for lock', {
            operationId,
            state: latest.state,
          });
          return;
        }

        releaseLock = await this.acquireOperationLock(operationId);
      }

      const operation = await this.operationQueries.getById(operationId);
      if (!operation) {
        throw new Error(`Operation ${operationId} not found`);
      }
      if (operation.state === 'finalized') {
        this.logger?.debug('Operation already finalized', { operationId });
        return;
      }

      if (operation.state === 'rolled_back' || operation.state === 'rolling_back') {
        this.logger?.debug('Operation was rolled back or is rolling back, skipping finalization', {
          operationId,
        });
        return;
      }

      if (operation.state !== 'pending') {
        throw new Error(`Cannot finalize operation in state ${operation.state}`);
      }
      if (isLegacyTokenlessP2pkSend(operation)) {
        const observation = await this.observeLegacyTokenlessP2pk(operation);
        if (!observation) {
          throw new ProofValidationError(`Cannot finalize unspent Send operation ${operationId}`);
        }
        result = await this.transactionRunner.run((tx) =>
          tx.perform(completePendingSend, observation),
        );
      } else {
        const sendSecrets = getSendProofSecrets(operation);
        const localProofs = await this.proofQueries.getProofsBySecrets(
          operation.mintUrl,
          sendSecrets,
        );
        const locallySpent =
          localProofs.length === new Set(sendSecrets).size &&
          localProofs.every((proof) => proof.state === 'spent');
        let observedSpentSecrets: string[] | undefined;
        if (!locallySpent) {
          const states = await this.checkProofStatesWithMint(
            operation.mintUrl,
            sendSecrets,
            operation.unit,
          );
          if (!states.every((state) => state.state === 'SPENT')) {
            throw new ProofValidationError(`Cannot finalize unspent Send operation ${operationId}`);
          }
          observedSpentSecrets = sendSecrets;
        }
        const updatedAt = Date.now();
        result = await this.transactionRunner.run((tx) =>
          tx.perform(completePendingSend, {
            operationId,
            updatedAt,
            spentProofSecrets: observedSpentSecrets,
          }),
        );
      }
    } finally {
      releaseLock?.();
    }
    if (result) this.publishCompletedSend(result);
  }

  /**
   * Cancel a prepared operation and release its reservations.
   * Reclaim commits its Output Allocation before mint I/O and applies the result atomically.
   * A reclaim whose mint call fails makes one attempt to settle from mint evidence before rejecting.
   * Throws if the operation is already in progress.
   */
  async rollback(operationId: string, reason = 'Rolled back by user action'): Promise<void> {
    const operation = await this.operationQueries.getById(operationId);
    if (!operation) throw new Error(`Operation ${operationId} not found`);
    const handler = this.handlerProvider.get(operation.method);
    if (operation.state !== 'prepared' && !handler.canReclaim) {
      throw new Error(`P2PK Send Operation in ${operation.state} state can not be rolled back.`);
    }
    return this.rollbackPersistedSend(operationId, reason);
  }

  private async rollbackPersistedSend(operationId: string, reason: string): Promise<void> {
    const releaseLock = await this.acquireOperationLock(operationId);
    let cancelled: CancelPreparedSendResult | undefined;
    let reclaimed: CompleteSendReclaimResult | undefined;
    let claimed: CompletePendingSendResult | undefined;
    let failure: { error: unknown } | undefined;
    try {
      const operation = await this.operationQueries.getById(operationId);
      if (!operation) {
        throw new Error(`Operation ${operationId} not found`);
      }
      if (operation.state === 'prepared') {
        const updatedAt = Date.now();
        cancelled = await this.transactionRunner.run((tx) =>
          tx.perform(cancelPreparedSend, {
            operationId,
            updatedAt,
            reason,
          }),
        );
      } else if (operation.state === 'pending' && operation.method === 'default') {
        const outcome = await this.reclaimPendingSend(operation, reason);
        if (outcome.status === 'rolled_back') reclaimed = outcome.result;
        else {
          claimed = outcome.result;
          failure = { error: outcome.error };
        }
      } else {
        throw new Error(`Cannot rollback operation in state ${operation.state}`);
      }
    } finally {
      releaseLock();
    }
    if (cancelled) this.publishCancelledSend(cancelled);
    if (reclaimed) this.publishReclaimedSend(reclaimed);
    if (claimed) this.publishCompletedSend(claimed);
    if (failure) throw failure.error;
  }

  private async reclaimPendingSend(operation: PendingSendOperation, reason: string) {
    const metadata = await this.mintMetadataRefresh.refreshAndCommitIfStale(operation.mintUrl);
    const remote = this.remote.open(metadata, operation.unit);
    const allocation = await this.allocateReclaim(operation, metadata, reason);
    if (allocation.status === 'rolled_back') return allocation;
    let submission: SendReclaimSubmission;
    try {
      const begun = await this.claimReclaim(allocation.operation, allocation.inputProofs);
      submission = { status: 'submit', ...begun, remote };
    } catch (error) {
      // A rotation can race authorization. Check the token before replacing its unsigned
      // allocation. A signing or persistence failure leaves the allocation intact.
      if (!(error instanceof OutputKeysetInactiveError)) throw error;
      const next = await this.reconcileReclaim(allocation.operation, reason);
      if (next.status === 'unresolved') throw error;
      if (next.status === 'claimed') return { ...next, error };
      if (next.status === 'rolled_back') return next;
      submission = next;
    }

    try {
      const result = await this.submitSendReclaim(submission, reason);
      return { status: 'rolled_back' as const, result };
    } catch (error) {
      // A definitive rejection rules out this first submission. Otherwise allow at
      // most one replay of the exact request, and only on fresh UNSPENT evidence.
      let outcome: SendReclaimOutcome;
      try {
        outcome = await this.resolveInterruptedReclaim(submission.operation, reason, {
          replayStoredRequest: !this.isDefinitiveSwapFailure(error),
        });
      } catch (resolveError) {
        this.logger?.warn('Could not settle a failed Send reclaim; leaving it for recovery', {
          operationId: operation.id,
          error: sendErrorDetail(submission.operation, resolveError),
        });
        throw error;
      }
      if (outcome.status === 'unresolved') throw error;
      if (outcome.status === 'claimed') return { ...outcome, error };
      return outcome;
    }
  }

  private publishReclaimedSend(reclaimed: CompleteSendReclaimResult): void {
    this.publishSavedProofs(reclaimed.operation.mintUrl, reclaimed.savedProofs);
    if (reclaimed.spentProofSecrets.length > 0)
      this.eventBus.emit('proofs:state-changed', {
        mintUrl: reclaimed.operation.mintUrl,
        secrets: reclaimed.spentProofSecrets,
        state: 'spent',
      });
    if (reclaimed.releasedProofSecrets.length > 0)
      this.eventBus.emit('proofs:released', {
        mintUrl: reclaimed.operation.mintUrl,
        secrets: reclaimed.releasedProofSecrets,
      });
    this.eventBus.emit('send:rolled-back', {
      mintUrl: reclaimed.operation.mintUrl,
      operationId: reclaimed.operation.id,
      operation: reclaimed.operation,
    });
  }

  /**
   * Allocate once or finish a reclaim that needs no Swap in the same transaction.
   * Only a reclaim with a durable request may commit in rolling_back.
   */
  private async allocateReclaim(
    operation: PendingSendOperation | RollingBackSendOperation,
    metadata: MintMetadata,
    reason: string,
    unspentInputs?: Proof[],
  ) {
    const updatedAt = Date.now();
    const activeKeys = selectActiveOutputKeyset(
      operation.mintUrl,
      operation.unit,
      metadata.keysets,
      {
        allowV3: true,
      },
    );
    const seed = await this.loadSeed();
    const begun = await this.transactionRunner.run(async (tx) => {
      if (operation.state === 'rolling_back') {
        const plan = operation.reclaimData;
        if (plan) {
          // Only explicit null proves no request could have been submitted. The conditional
          // abandonment below also checks this exact plan and revision in storage.
          if (plan.outputData.witnesses !== null || !unspentInputs)
            throw new SendOperationConflictError(operation.id);
          await tx.mintMetadata.assertTrusted(operation.mintUrl);
          const ids = getOutputKeysetIds(plan.outputData);
          const inactive = await tx.mintMetadata.findInactiveKeysets(
            operation.mintUrl,
            operation.unit,
            ids,
            sendOutputPolicy(operation.method),
          );
          if (ids.length !== 1 || inactive.length !== 1)
            throw new SendOperationConflictError(operation.id);
        }
        await tx.perform(abandonSendReclaim, {
          expected: operation,
          operationId: operation.id,
          expectedRevision: operation.revision ?? 0,
          updatedAt,
        });
      }
      const allocation = await tx.perform(beginSendReclaim, {
        operationId: operation.id,
        updatedAt,
        activeKeys,
        seed,
      });
      if (
        unspentInputs &&
        (!sameProofSet(allocation.inputProofs, unspentInputs) ||
          allocation.operation.reclaimData?.outputData.witnesses !== null ||
          allocation.inputProofs.some(
            (proof) => proof.usedByOperationId != null && proof.usedByOperationId !== operation.id,
          ))
      )
        throw new SendOperationConflictError(operation.id);
      if (allocation.operation.reclaimData) return { status: 'allocated' as const, ...allocation };

      // Empty inputs and fees consuming the entire token leave nothing to submit or recover.
      const result = await tx.perform(completeSendReclaim, {
        expected: allocation.operation,
        operationId: operation.id,
        updatedAt,
        reason,
        proofs: [],
      });
      return { status: 'rolled_back' as const, result, skippedForFees: allocation.skippedForFees };
    });
    if (begun.status === 'allocated' && begun.counter)
      this.eventBus.emit('counter:updated', begun.counter);
    if (begun.skippedForFees) {
      this.logger?.warn('Cannot reclaim send proofs because fees consume the amount', {
        operationId: operation.id,
      });
    }
    return begun;
  }

  private async claimReclaim(operation: RollingBackSendOperation, inputProofs: Proof[]) {
    const plan = operation.reclaimData;
    if (!plan) throw new SendOperationConflictError(operation.id);
    if (plan.outputData.witnesses === undefined && !inputProofs.some(({ id }) => isBlsKeyset(id)))
      return { operation, inputProofs };
    const authorization =
      plan.outputData.witnesses === null ? await signSendSwap(operation, inputProofs) : undefined;
    const updatedAt = Date.now();
    return this.transactionRunner.run((tx) =>
      tx.perform(claimSendReclaim, { expected: operation, authorization, updatedAt }),
    );
  }

  /** All inputs are confirmed UNSPENT. A signed reclaim can only replay its original Swap. */
  private async claimUnspentReclaim(
    operation: RollingBackSendOperation,
    inputProofs: Proof[],
    metadata: MintMetadata,
    remote: SendRemoteSession,
    reason: string,
  ): Promise<SendReclaimSubmission | SendReclaimOutcome> {
    const outputs = operation.reclaimData?.outputData;
    if (outputs?.witnesses !== null)
      return { status: 'submit', ...(await this.claimReclaim(operation, inputProofs)), remote };

    try {
      assertSubmittableOutputKeysets(
        'send',
        operation.id,
        operation.mintUrl,
        metadata.keysets,
        operation.unit,
        sendOutputPolicy(operation.method),
        outputs,
      );
      return { status: 'submit', ...(await this.claimReclaim(operation, inputProofs)), remote };
    } catch (error) {
      if (!(error instanceof OutputKeysetInactiveError)) throw error;
    }

    // The authorization transaction may have observed a newer keyset than our remote.
    // Try one replacement. Another rotation leaves its unsigned allocation for recovery.
    const fresh = await this.mintMetadataRefresh.refreshAndCommitIfStale(operation.mintUrl);
    const replacementRemote = this.remote.open(fresh, operation.unit);
    const replacement = await this.allocateReclaim(operation, fresh, reason, inputProofs);
    if (replacement.status === 'rolled_back') return replacement;
    return {
      status: 'submit',
      ...(await this.claimReclaim(replacement.operation, replacement.inputProofs)),
      remote: replacementRemote,
    };
  }

  /** Submit the committed reclaim request and apply the result. */
  private async submitSendReclaim(
    { operation, inputProofs, remote }: SendReclaimSubmission,
    reason: string,
  ): Promise<CompleteSendReclaimResult> {
    if (!operation.reclaimData) throw new SendOperationConflictError(operation.id);
    const proofs = await remote.reclaim(inputProofs, operation.reclaimData.outputData);
    return this.applySendReclaim(operation, proofs, reason);
  }

  private async applySendReclaim(
    operation: RollingBackSendOperation,
    proofs: Proof[],
    reason: string,
  ): Promise<CompleteSendReclaimResult> {
    const updatedAt = Date.now();
    const reclaimedProofs = mapProofToCoreProof(operation.mintUrl, 'ready', proofs, {
      unit: operation.unit,
    });
    return this.transactionRunner.run((tx) =>
      tx.perform(completeSendReclaim, {
        expected: operation,
        operationId: operation.id,
        updatedAt,
        reason,
        proofs: reclaimedProofs,
      }),
    );
  }

  private async resolveInterruptedReclaim(
    operation: RollingBackSendOperation,
    reason: string,
    options?: { replayStoredRequest: boolean },
  ): Promise<SendReclaimOutcome> {
    const next = await this.reconcileReclaim(operation, reason, options);
    if (next.status !== 'submit') return next;
    return { status: 'rolled_back', result: await this.submitSendReclaim(next, reason) };
  }

  /**
   * Settle from evidence or return one committed request for submission under the operation
   * lock. Only the live caller handles a first submission failure inline. Recovery never loops.
   */
  private async reconcileReclaim(
    operation: RollingBackSendOperation,
    reason: string,
    options: { replayStoredRequest: boolean } = { replayStoredRequest: true },
  ): Promise<SendReclaimOutcome | SendReclaimSubmission> {
    const plan = operation.reclaimData;
    const secrets = plan ? plan.inputProofSecrets : getSendProofSecrets(operation);
    const stored = await this.proofQueries.getProofsBySecrets(operation.mintUrl, secrets);
    const bySecret = new Map(stored.map((proof) => [proof.secret, proof]));
    if (secrets.length === 0 || bySecret.size !== secrets.length) {
      return { status: 'unresolved', reason: 'token_proofs_missing' };
    }
    const inputProofs = secrets.map((secret) => bySecret.get(secret)!);
    const outputSecrets = plan
      ? getSecretsFromSerializedOutputData(plan.outputData).keepSecrets
      : [];

    if (plan) {
      // The mint signs these outputs only for this request, so holding all of them, for example
      // after a Restore, shows the reclaim landed. Completion keeps the stored rows as they are.
      const held = await this.proofQueries.getProofsBySecrets(operation.mintUrl, outputSecrets);
      if (outputSecrets.length > 0 && held.length === outputSecrets.length) {
        return {
          status: 'rolled_back',
          result: await this.applySendReclaim(operation, held, reason),
        };
      }
    }

    const metadata = await this.mintMetadataRefresh.refreshAndCommitIfStale(operation.mintUrl);
    const remote = this.remote.open(metadata, operation.unit);
    const states = await remote.checkProofStates(inputProofs);
    if (states.length !== inputProofs.length) {
      return { status: 'unresolved', reason: 'proof_states_incomplete' };
    }
    const allUnspent = states.every((state) => state.state === 'UNSPENT');
    const allSpent = states.every((state) => state.state === 'SPENT');

    if (!plan) {
      // Revisions and persisted reclaim requests arrived together. Only historical rows
      // can start again at revision zero. A signed v3 split can also issue legacy proofs.
      if (
        (operation.revision ?? 0) !== 0 ||
        operation.outputData?.witnesses !== undefined ||
        !allUnspent ||
        inputProofs.some((proof) => proof.state !== 'inflight' || isBlsKeyset(proof.id))
      ) {
        return { status: 'unresolved', reason: 'no_stored_request' };
      }
      // Nothing was reclaimed or claimed. Start again with a stored request.
      const allocation = await this.allocateReclaim(operation, metadata, reason);
      if (allocation.status === 'rolled_back') return allocation;
      const begun = await this.claimReclaim(allocation.operation, allocation.inputProofs);
      return { status: 'submit', ...begun, remote };
    }

    if (allUnspent) {
      if (!options.replayStoredRequest) {
        return { status: 'unresolved', reason: 'request_not_replayed' };
      }
      return this.claimUnspentReclaim(operation, inputProofs, metadata, remote, reason);
    }
    if (!allSpent) {
      return { status: 'unresolved', reason: 'token_proofs_unsettled' };
    }

    // Explicit null proves the reclaim was never submitted. Otherwise only a strict Restore
    // can show that the mint signed none of its outputs.
    const restored =
      plan.outputData.witnesses === null
        ? []
        : await remote.restoreOutputs(plan.outputData, { requireComplete: true });
    if (restored.length === 0) {
      // The token proofs are spent and the reclaim never landed: the recipient claimed.
      const updatedAt = Date.now();
      const result = await this.transactionRunner.run(async (tx) => {
        await tx.perform(abandonSendReclaim, {
          expected: operation,
          operationId: operation.id,
          expectedRevision: operation.revision ?? 0,
          updatedAt,
        });
        return tx.perform(completePendingSend, {
          operationId: operation.id,
          updatedAt,
          spentProofSecrets: plan.inputProofSecrets,
        });
      });
      return { status: 'claimed', result };
    }
    const restoredSecrets = new Set(restored.map((proof) => proof.secret));
    if (
      restored.length !== outputSecrets.length ||
      !outputSecrets.every((secret) => restoredSecrets.has(secret))
    ) {
      return { status: 'unresolved', reason: 'outputs_partly_restored' };
    }
    return {
      status: 'rolled_back',
      result: await this.applySendReclaim(operation, restored, reason),
    };
  }

  /** Recovery entry: take the operation lock, settle, then publish outside the lock. */
  private async recoverRollingBackOperation(op: SendOperation): Promise<void> {
    let releaseLock: () => void;
    try {
      releaseLock = await this.acquireOperationLock(op.id);
    } catch (error) {
      if (!(error instanceof OperationInProgressError)) throw error;
      this.logger?.debug('Skipping rolling_back Send recovery because it is in progress', {
        operationId: op.id,
      });
      return;
    }
    let outcome: SendReclaimOutcome;
    try {
      const latest = await this.operationQueries.getById(op.id);
      if (!latest || latest.state !== 'rolling_back') {
        this.logger?.debug('Skipping rolling_back Send recovery because state changed', {
          operationId: op.id,
          state: latest?.state,
        });
        return;
      }
      outcome =
        latest.method === 'default'
          ? await this.resolveInterruptedReclaim(latest, 'Reclaim completed during recovery')
          : { status: 'unresolved', reason: 'method_without_reclaim' };
    } finally {
      releaseLock();
    }

    if (outcome.status === 'rolled_back') {
      this.publishReclaimedSend(outcome.result);
      this.logger?.info('Completed an interrupted Send reclaim during recovery', {
        operationId: op.id,
      });
      return;
    }
    if (outcome.status === 'claimed') {
      this.publishCompletedSend(outcome.result);
      this.logger?.info('Interrupted Send reclaim found the token claimed', {
        operationId: op.id,
        state: outcome.result.operation.state,
      });
      return;
    }
    const detail = UNRESOLVED_RECLAIM_DETAIL[outcome.reason];
    switch (outcome.reason) {
      // The stored record cannot settle these; the value is only reachable through a Restore.
      case 'token_proofs_missing':
      case 'no_stored_request':
      case 'method_without_reclaim':
        this.logger?.warn(
          'Found operation stuck in rolling_back state. ' +
            'This indicates a crash during rollback. Manual recovery via seed restore may be needed.',
          {
            operationId: op.id,
            mintUrl: op.mintUrl,
            amount: op.amount,
            reason: outcome.reason,
            detail,
          },
        );
        return;
      default:
        this.logger?.warn('Send reclaim outcome remains ambiguous; preserving recovery material', {
          operationId: op.id,
          reason: outcome.reason,
          detail,
        });
    }
  }

  /**
   * Recover pending operations on startup.
   * This should be called during initialization.
   * Throws if recovery is already in progress.
   */
  async recoverPendingOperations(): Promise<void> {
    if (this.recoveryLock) {
      throw new Error('Recovery is already in progress');
    }

    let releaseRecoveryLock: () => void;
    this.recoveryLock = new Promise<void>((resolve) => {
      releaseRecoveryLock = resolve;
    });

    try {
      let initCount = 0;
      let executingCount = 0;
      let pendingCount = 0;
      let rollingBackCount = 0;
      let orphanCount = 0;

      // 1. Clean up failed init operations
      const initOps = await this.operationQueries.getByState('init');
      for (const op of initOps) {
        await this.recoverInitOperation(op as InitSendOperation);
        initCount++;
      }

      // 2. Log warnings for prepared operations (leave for user to decide)
      const preparedOps = await this.operationQueries.getByState('prepared');
      for (const op of preparedOps) {
        this.logger?.warn('Found stale prepared operation, user can rollback manually', {
          operationId: op.id,
        });
      }

      // 3. Recover executing operations
      const executingOps = await this.operationQueries.getByState('executing');
      for (const op of executingOps) {
        try {
          await this.recoverExecutingOperation(op as ExecutingSendOperation);
          executingCount++;
        } catch (e) {
          this.logger?.error('Error recovering executing operation', {
            operationId: op.id,
            error: sendErrorDetail(op, e),
          });
        }
      }

      // 4. Check pending operations
      const pendingOps = await this.operationQueries.getByState('pending');
      for (const op of pendingOps) {
        try {
          await this.checkPendingOperation(op as PendingSendOperation);
          pendingCount++;
        } catch (e) {
          this.logger?.error('Error checking pending operation', {
            operationId: op.id,
            error: sendErrorDetail(op, e),
          });
        }
      }

      // 5. Settle interrupted reclaims from mint evidence
      const rollingBackOps = await this.operationQueries.getByState('rolling_back');
      for (const op of rollingBackOps) {
        try {
          await this.recoverRollingBackOperation(op);
        } catch (e) {
          this.logger?.error('Error recovering rolling_back operation', {
            operationId: op.id,
            error: sendErrorDetail(op, e),
          });
        }
        rollingBackCount++;
      }

      // 6. Clean up orphaned proof reservations
      orphanCount = await this.cleanupOrphanedReservations();

      this.logger?.info('Recovery completed', {
        initOperations: initCount,
        executingOperations: executingCount,
        pendingOperations: pendingCount,
        rollingBackOperations: rollingBackCount,
        orphanedReservations: orphanCount,
      });
    } finally {
      this.recoveryLock = null;
      releaseRecoveryLock!();
    }
  }

  /**
   * Clean up a failed init operation.
   * Releases any orphaned proof reservations and deletes the operation.
   */
  private async recoverInitOperation(op: InitSendOperation): Promise<void> {
    const result = await this.transactionRunner.run((tx) =>
      tx.perform(cleanupLegacySendInit, op.id),
    );
    if (result.releasedProofSecrets.length > 0) {
      this.eventBus.emit('proofs:released', {
        mintUrl: result.mintUrl,
        secrets: result.releasedProofSecrets,
      });
    }
    this.logger?.info('Cleaned up failed init operation', { operationId: op.id });
  }

  /**
   * Recover an executing swap using only its persisted inputs, outputs, and memo.
   */
  private async recoverExecutingOperation(op: ExecutingSendOperation): Promise<void> {
    const latest = await this.operationQueries.getById(op.id);
    if (!latest || latest.state !== 'executing') {
      this.logger?.debug('Skipping executing Send recovery because state changed', {
        operationId: op.id,
        state: latest?.state,
      });
      return;
    }
    if (!latest.needsSwap) {
      const updatedAt = Date.now();
      const recovered = await this.transactionRunner.run((tx) =>
        tx.perform(recoverLegacyExactSend, {
          operationId: latest.id,
          updatedAt,
        }),
      );
      if (recovered.readyProofSecrets.length > 0) {
        this.eventBus.emit('proofs:state-changed', {
          mintUrl: recovered.operation.mintUrl,
          secrets: recovered.readyProofSecrets,
          state: 'ready',
        });
      }
      this.publishCancelledSend(recovered);
      return;
    }
    if (!latest.outputData) {
      this.logger?.warn('Executing Send lacks a persisted swap request; leaving it for recovery', {
        operationId: latest.id,
      });
      return;
    }

    const storedInputs = await this.proofQueries.getProofsBySecrets(
      latest.mintUrl,
      latest.inputProofSecrets,
    );
    const inputBySecret = new Map(storedInputs.map((proof) => [proof.secret, proof]));
    if (!inputBySecret.size || inputBySecret.size !== latest.inputProofSecrets.length) {
      throw new ProofValidationError('Cannot recover Send operation: missing input proof metadata');
    }
    const inputProofs = latest.inputProofSecrets.map(
      (secret) => inputBySecret.get(secret) as Proof,
    );
    const remote = this.remote.open(
      await this.mintMetadataRefresh.refreshAndCommitIfStale(latest.mintUrl),
      latest.unit,
    );
    const inputStates = await remote.checkProofStates(inputProofs);
    if (inputStates.length !== inputProofs.length) {
      this.logger?.warn(
        'Executing Send proof-state response was incomplete; preserving recovery material',
        { operationId: latest.id },
      );
      return;
    }
    const allUnspent = inputStates.every((state) => state.state === 'UNSPENT');
    const allSpent = inputStates.every((state) => state.state === 'SPENT');

    if (!allUnspent && !allSpent) {
      this.logger?.warn('Executing Send outcome remains ambiguous; preserving recovery material', {
        operationId: latest.id,
      });
      return;
    }

    const claimedAt = Date.now();
    const claimed = await this.transactionRunner.run((tx) =>
      tx.perform(claimSendRecovery, {
        action: allUnspent ? 'replay' : 'restore',
        expected: latest,
        operationId: latest.id,
        expectedRevision: latest.revision ?? 0,
        updatedAt: claimedAt,
      }),
    );
    if (claimed.action === 'replay') {
      const outcome = await this.submitPersistedSwap(
        claimed.operation,
        claimed.request,
        remote,
        'replay',
      );
      if (outcome.status === 'FAILED') {
        this.publishFailedSwap(outcome.result);
      } else {
        this.publishAppliedSwap(outcome.result);
      }
      this.logger?.info('Replayed executing Send from its persisted request', {
        operationId: latest.id,
        result: outcome.status,
      });
      return;
    }

    const recoveryOperation = claimed.operation;

    const outputSecrets = getSecretsFromSerializedOutputData(recoveryOperation.outputData);
    const expectedSecrets = [...outputSecrets.keepSecrets, ...outputSecrets.sendSecrets];
    const storedOutputs = await this.proofQueries.getProofsBySecrets(
      recoveryOperation.mintUrl,
      expectedSecrets,
    );
    const recoveredBySecret = new Map<string, Proof>(
      storedOutputs
        .filter((proof) => proof.createdByOperationId === recoveryOperation.id)
        .map((proof) => [proof.secret, proof]),
    );
    if (!expectedSecrets.every((secret) => recoveredBySecret.has(secret))) {
      // Older Sends can have locally settled change that Restore no longer returns. For a
      // fresh v3 result require the mint's complete, matching set of unspent outputs.
      const recovered =
        !recoveredBySecret.size && inputProofs.some(({ id }) => isBlsKeyset(id))
          ? await remote.restoreOutputs(recoveryOperation.outputData, { requireComplete: true })
          : await remote.restoreOutputs(recoveryOperation.outputData);
      for (const proof of recovered) {
        if (!recoveredBySecret.has(proof.secret)) recoveredBySecret.set(proof.secret, proof);
      }
    }
    if (!expectedSecrets.every((secret) => recoveredBySecret.has(secret))) {
      this.logger?.warn(
        'Executing Send outputs could not be fully reconstructed; preserving recovery material',
        { operationId: recoveryOperation.id },
      );
      return;
    }

    const keepProofs = mapProofToCoreProof(
      recoveryOperation.mintUrl,
      'ready',
      outputSecrets.keepSecrets.map((secret) => recoveredBySecret.get(secret)!),
      { unit: recoveryOperation.unit, createdByOperationId: recoveryOperation.id },
    );
    const sendProofs = mapProofToCoreProof(
      recoveryOperation.mintUrl,
      'inflight',
      outputSecrets.sendSecrets.map((secret) => recoveredBySecret.get(secret)!),
      { unit: recoveryOperation.unit, createdByOperationId: recoveryOperation.id },
    );
    const token: Token = {
      mint: recoveryOperation.mintUrl,
      proofs: outputSecrets.sendSecrets.map((secret) =>
        bearerTokenProof(recoveredBySecret.get(secret)!),
      ),
      unit: recoveryOperation.unit,
      ...(recoveryOperation.executionMemo ? { memo: recoveryOperation.executionMemo } : {}),
    };
    const appliedAt = Date.now();
    const applied = await this.transactionRunner.run((tx) =>
      tx.perform(applySendResult, {
        expected: recoveryOperation,
        operationId: recoveryOperation.id,
        updatedAt: appliedAt,
        keepProofs,
        sendProofs,
        token,
      }),
    );
    this.publishAppliedSwap(applied);
    this.logger?.info('Restored executing Send outputs from its persisted request', {
      operationId: recoveryOperation.id,
    });
  }

  /**
   * Check a pending operation to see if it should be finalized.
   */
  async checkPendingOperation(op: PendingSendOperation): Promise<void> {
    const latest = await this.operationQueries.getById(op.id);
    if (!latest || latest.state !== 'pending') return;
    return this.checkPersistedSend(latest);
  }

  private async checkPersistedSend(op: PendingSendOperation): Promise<void> {
    const latest = await this.operationQueries.getById(op.id);
    if (!latest || latest.state !== 'pending') return;
    const sendSecrets = getSendProofSecrets(latest);
    let completion: CompletePendingSendInput | null;
    try {
      if (isLegacyTokenlessP2pkSend(latest)) {
        completion = await this.observeLegacyTokenlessP2pk(latest);
      } else {
        const states = await this.checkProofStatesWithMint(
          latest.mintUrl,
          sendSecrets,
          latest.unit,
        );
        completion = states.every((state) => state.state === 'SPENT')
          ? { operationId: latest.id, updatedAt: Date.now(), spentProofSecrets: sendSecrets }
          : null;
      }
    } catch (_e) {
      this.logger?.warn('Could not reach mint for recovery, will retry later', {
        operationId: latest.id,
        mintUrl: latest.mintUrl,
      });
      return;
    }

    if (!completion) {
      this.logger?.debug('Pending operation token not yet claimed, leaving as pending', {
        operationId: latest.id,
      });
      return;
    }

    const result = await this.transactionRunner.run((tx) =>
      tx.perform(completePendingSend, completion),
    );
    this.publishCompletedSend(result);
    this.logger?.info('Send operation finalized during recovery', { operationId: latest.id });
  }

  /**
   * Apply SPENT evidence and any resulting Send completion in one transaction. Partial evidence
   * leaves the Send pending. Duplicate evidence is harmless; no watcher has proof write authority.
   * Legacy tokenless P2PK Sends still require verification of their complete exact output plan.
   * Callers supply trusted mint evidence. A true result means the observation was handled, not
   * necessarily that the Send finalized.
   */
  async applyProofStateObservation(
    operationId: string,
    spentSecrets: readonly string[],
  ): Promise<boolean> {
    const operation = await this.operationQueries.getById(operationId);
    if (!operation || operation.state !== 'pending') return false;
    const expected = new Set(getSendProofSecrets(operation));
    if (spentSecrets.some((secret) => !expected.has(secret))) {
      throw new ProofValidationError('Observed proof does not belong to Send operation');
    }
    if (spentSecrets.length === 0) return false;
    const completion = isLegacyTokenlessP2pkSend(operation)
      ? await this.observeLegacyTokenlessP2pk(operation)
      : { operationId, updatedAt: Date.now(), spentProofSecrets: [...new Set(spentSecrets)] };
    if (!completion) return true;
    const result = await this.transactionRunner.run((tx) =>
      tx.perform(completePendingSend, completion),
    );
    this.publishCompletedSend(result);
    return true;
  }

  /**
   * Reassess persisted proof evidence without polling. Legacy tokenless P2PK records wait for
   * Operation Recovery or a new observation to verify their complete allocation with the mint.
   * The completion transition rechecks state, exact proofs and ownership in its transaction.
   */
  async advancePendingOperation(operationId: string): Promise<void> {
    const operation = await this.operationQueries.getById(operationId);
    if (!operation || operation.state !== 'pending') return;
    if (isLegacyTokenlessP2pkSend(operation)) return;
    const secrets = getSendProofSecrets(operation);
    const proofs = await this.proofQueries.getProofsBySecrets(operation.mintUrl, secrets);
    if (
      secrets.length === 0 ||
      proofs.length !== new Set(secrets).size ||
      proofs.some((proof) => proof.state !== 'spent')
    )
      return;
    const updatedAt = Date.now();
    const result = await this.transactionRunner.run((tx) =>
      tx.perform(completePendingSend, { operationId, updatedAt }),
    );
    this.publishCompletedSend(result);
  }

  /**
   * Discover pending Send targets by operation or by a local proof-event hint. No writes or remote
   * effects occur here. Missing/terminal owners and proofs reserved by another operation are omitted.
   * Legacy tokenless outputs are derived from their persisted allocation, without fabricating rows.
   */
  async getProofObservationTargets(
    input: string | { mintUrl: string; secrets: string[] },
  ): Promise<SendProofObservationTarget[]> {
    const requested = typeof input === 'string' ? undefined : new Set(input.secrets);
    const mintUrl = typeof input === 'string' ? undefined : normalizeMintUrl(input.mintUrl);
    const candidates =
      typeof input === 'string'
        ? [input]
        : (await this.proofQueries.getProofsBySecrets(mintUrl!, input.secrets))
            .map((proof) => proof.usedByOperationId ?? proof.createdByOperationId)
            .filter((id): id is string => id != null);
    const targets: SendProofObservationTarget[] = [];
    for (const operationId of new Set(candidates)) {
      const operation = await this.operationQueries.getById(operationId);
      if (
        !operation ||
        operation.state !== 'pending' ||
        (mintUrl !== undefined && operation.mintUrl !== mintUrl)
      )
        continue;
      const secrets = getSendProofSecrets(operation);
      const proofs = new Map(
        (await this.proofQueries.getProofsBySecrets(operation.mintUrl, secrets)).map((proof) => [
          proof.secret,
          proof,
        ]),
      );
      const legacy = isLegacyTokenlessP2pkSend(operation)
        ? new Map(
            getProofStateInputsFromSerializedOutputs(operation.outputData.send).map((proof) => [
              proof.secret,
              proof,
            ]),
          )
        : undefined;
      for (const secret of secrets) {
        if (requested && !requested.has(secret)) continue;
        const proof = proofs.get(secret);
        if (proof && proof.state !== 'inflight' && proof.state !== 'spent') continue;
        if (proof && proof.usedByOperationId != null && proof.usedByOperationId !== operationId)
          continue;
        if (
          proof &&
          !(operation.needsSwap
            ? proof.createdByOperationId === operationId
            : canCompleteWithInput(proof, operationId))
        )
          continue;
        const id = proof?.id ?? legacy?.get(secret)?.id;
        if (!id) continue;
        targets.push({
          operationId,
          mintUrl: operation.mintUrl,
          unit: operation.unit,
          id,
          secret,
          state: proof?.state === 'spent' ? 'spent' : 'inflight',
        });
      }
    }
    return targets;
  }

  private async observeLegacyTokenlessP2pk(
    operation: PendingSendOperation & {
      outputData: NonNullable<PendingSendOperation['outputData']>;
    },
  ): Promise<CompletePendingSendInput | null> {
    const outputData = structuredClone(operation.outputData);
    const proofInputs = getProofStateInputsFromSerializedOutputs(outputData.send);
    if (
      proofInputs.some((proof) => !proof.id || !proof.secret) ||
      new Set(proofInputs.map((proof) => proof.secret)).size !== proofInputs.length
    ) {
      throw new ProofValidationError('Cannot check legacy P2PK Send: invalid output allocation');
    }
    const remote = this.remote.open(
      await this.mintMetadataRefresh.refreshAndCommitIfStale(operation.mintUrl),
      operation.unit,
    );
    const states = await remote.checkProofStates(proofInputs);
    if (states.length !== proofInputs.length) {
      throw new ProofValidationError('Cannot check legacy P2PK Send: incomplete mint response');
    }
    if (!states.every((state) => state.state === 'SPENT')) return null;
    return {
      operationId: operation.id,
      updatedAt: Date.now(),
      spentProofSecrets: proofInputs.map((proof) => proof.secret),
      legacyP2pkOutputObservation: {
        expectedRevision: operation.revision ?? 0,
        mintUrl: operation.mintUrl,
        unit: operation.unit,
        outputData,
      },
    };
  }

  /**
   * Check proof states with the mint.
   */
  private async checkProofStatesWithMint(
    mintUrl: string,
    secrets: string[],
    unit: string,
  ): Promise<CashuProofState[]> {
    const remote = this.remote.open(
      await this.mintMetadataRefresh.refreshAndCommitIfStale(mintUrl),
      unit,
    );
    const proofInputs = await this.proofQueries.getProofsBySecrets(mintUrl, secrets);
    if (proofInputs.length !== secrets.length) {
      throw new ProofValidationError('Cannot check proof states: missing proof metadata');
    }
    const states = await remote.checkProofStates(proofInputs);
    if (states.length !== proofInputs.length) {
      throw new ProofValidationError('Cannot check proof states: incomplete mint response');
    }
    return states;
  }

  /**
   * Clean up orphaned proof reservations.
   * Releases proofs reserved by known terminal Sends; unidentified owners remain reserved.
   */
  private async cleanupOrphanedReservations(): Promise<number> {
    const result = await this.transactionRunner.run((tx) =>
      tx.perform(cleanupOrphanedSendReservations),
    );
    for (const group of result.released) {
      this.eventBus.emit('proofs:released', group);
    }
    if (result.count > 0) {
      this.logger?.info('Released orphaned proof reservations', { count: result.count });
    }
    return result.count;
  }

  private publishPrepared(result: PrepareSendResult): void {
    if (result.counter) {
      this.eventBus.emit('counter:updated', result.counter);
    }
    this.eventBus.emit('proofs:reserved', {
      mintUrl: result.reservation.mintUrl,
      operationId: result.reservation.operationId,
      secrets: result.reservation.secrets,
      amount: {
        amount: result.reservation.amount,
        unit: result.reservation.unit,
      },
    });
    this.eventBus.emit('send:prepared', {
      mintUrl: result.operation.mintUrl,
      operationId: result.operation.id,
      operation: result.operation,
    });
  }

  private publishSavedProofs(
    mintUrl: string,
    savedProofs: import('@core/types.ts').CoreProof[],
  ): void {
    const groups = new Map<string, typeof savedProofs>();
    for (const proof of savedProofs) groups.set(proof.id, [...(groups.get(proof.id) ?? []), proof]);
    for (const [keysetId, proofs] of groups)
      this.eventBus.emit('proofs:saved', { mintUrl, keysetId, proofs });
  }

  private publishAppliedSwap(result: ApplySendResult): void {
    if (!result.changed) return;

    // Saved inflight proofs can immediately trigger watcher finalization.
    this.eventBus.emit('send:pending', {
      mintUrl: result.operation.mintUrl,
      operationId: result.operation.id,
      operation: result.operation,
      token: result.operation.token!,
    });
    this.publishSavedProofs(result.operation.mintUrl, result.savedProofs);
    if (result.inflightProofSecrets.length > 0) {
      this.eventBus.emit('proofs:state-changed', {
        mintUrl: result.operation.mintUrl,
        secrets: result.inflightProofSecrets,
        state: 'inflight',
      });
    }
    this.eventBus.emit('proofs:state-changed', {
      mintUrl: result.operation.mintUrl,
      secrets: result.spentInputSecrets,
      state: 'spent',
    });
  }

  private publishFailedSwap(result: FailSendExecutionResult): void {
    if (!result.changed) return;

    this.eventBus.emit('proofs:released', {
      mintUrl: result.operation.mintUrl,
      secrets: result.releasedInputSecrets,
    });
    this.eventBus.emit('send:rolled-back', {
      mintUrl: result.operation.mintUrl,
      operationId: result.operation.id,
      operation: result.operation,
    });
  }

  private publishCancelledSend(result: CancelPreparedSendResult): void {
    if (!result.changed) return;
    this.eventBus.emit('proofs:released', {
      mintUrl: result.operation.mintUrl,
      secrets: result.releasedInputSecrets,
    });
    this.eventBus.emit('send:rolled-back', {
      mintUrl: result.operation.mintUrl,
      operationId: result.operation.id,
      operation: result.operation,
    });
    this.logger?.info('Prepared Send operation cancelled', { operationId: result.operation.id });
  }

  private publishCompletedSend(result: CompletePendingSendResult): void {
    if (!result.changed) return;
    if (result.spentProofSecrets.length > 0) {
      this.eventBus.emit('proofs:state-changed', {
        mintUrl: result.operation.mintUrl,
        secrets: result.spentProofSecrets,
        state: 'spent',
      });
    }
    if (result.releasedInputSecrets.length > 0) {
      this.eventBus.emit('proofs:released', {
        mintUrl: result.operation.mintUrl,
        secrets: result.releasedInputSecrets,
      });
    }
    if (result.operation.state === 'finalized') {
      this.eventBus.emit('send:finalized', {
        mintUrl: result.operation.mintUrl,
        operationId: result.operation.id,
        operation: result.operation,
      });
      this.logger?.info('Send operation finalized', { operationId: result.operation.id });
    }
  }

  private isDefinitiveSwapFailure(error: unknown): error is MintOperationError {
    return error instanceof MintOperationError && DEFINITIVE_SWAP_MINT_ERROR_CODES.has(error.code);
  }

  private normalizeMemo(memo: string): string | undefined {
    const trimmed = memo.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  /**
   * Get an operation by ID.
   */
  async getOperation(operationId: string): Promise<SendOperation | null> {
    return this.operationQueries.getById(operationId);
  }

  /**
   * Get all pending operations.
   */
  async getPendingOperations(): Promise<SendOperation[]> {
    return this.operationQueries.getPending();
  }

  /**
   * Get all prepared operations.
   */
  async getPreparedOperations(): Promise<PreparedSendOperation[]> {
    const ops = await this.operationQueries.getByState('prepared');
    return ops.filter((op): op is PreparedSendOperation => op.state === 'prepared');
  }
}
