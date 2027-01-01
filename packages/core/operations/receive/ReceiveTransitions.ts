import { Amount, isBlsKeyset, sumProofs } from '@cashu/cashu-ts';
import { normalizeUnit } from '@core/amounts.ts';
import {
  OutputKeysetInactiveError,
  ProofValidationError,
  ReceiveOperationConflictError,
} from '@core/models/Error.ts';
import { getOutputKeysetIds } from '@core/proofs/KeysetSelection.ts';
import { sameSpendInfo } from '@core/proofs/SpendInfo.ts';
import type {
  ReceiveOperation,
  PreparedOrLaterOperation,
  PreparedReceiveOperation,
  ExecutingReceiveOperation,
  FinalizedReceiveOperation,
  RolledBackReceiveOperation,
} from '@core/operations/receive/ReceiveOperation.ts';
import type { CoreProof } from '@core/types.ts';
import { getSecretsFromSerializedOutputData } from '@core/utils.ts';
import {
  amountsFromReceive,
  assertPaymentRequestNetAmount,
} from '../paymentRequestReceive/PaymentRequestReceiveOperation.ts';
import { assertPaymentRequestChildLink } from '../paymentRequestReceive/PaymentRequestReceiveQueries.ts';
import type {
  PrepareReceiveInput,
  PrepareReceiveResult,
  ReceiveOperationInput,
  ClaimReceiveRecoveryInput,
  ApplyReceiveResultInput,
  FailReceiveInput,
  ApplyReceiveResult,
} from './ReceiveTransitionTypes.ts';
import {
  assertSameReceiveRequest,
  authorizedInputs,
  type ReceiveAuthorization,
} from './ReceiveSwap.ts';
import { withoutV3Witness } from '../Swap.ts';
import type { CoreTransaction } from '../../transactions/CoreTransaction.ts';
import { defineTransition } from '../../transactions/Transition.ts';

/** Commit the output allocation with legacy witnesses and any v3 spending authority. */
export const prepareReceive = defineTransition(
  async (tx, input: PrepareReceiveInput): Promise<PrepareReceiveResult> => {
    const stored = await tx.receiveOperations.getById(input.operation.id);
    if (stored && stored.state !== 'init') throw new ReceiveOperationConflictError(stored.id);
    // A legacy init row, when present, is authoritative over a caller's draft.
    const operation = stored ?? input.operation;
    if (
      operation.inputProofs.length === 0 ||
      new Set(operation.inputProofs.map((proof) => proof.secret)).size !==
        operation.inputProofs.length ||
      operation.inputProofs.some((proof) => !proof.secret || Amount.from(proof.amount).isZero()) ||
      !sumProofs(operation.inputProofs).equals(operation.amount)
    )
      throw new ProofValidationError('Receive operation has invalid input proofs');
    await tx.mintMetadata.assertTrusted(operation.mintUrl);
    const fee = await tx.proofs.getFee(operation.mintUrl, operation.unit, operation.inputProofs);
    if (operation.amount.lessThanOrEqual(fee)) {
      throw new ProofValidationError('Receive amount is not sufficient after fees');
    }
    const allocation = await tx.outputs.allocate({
      mintUrl: operation.mintUrl,
      unit: operation.unit,
      activeKeys: input.activeKeys,
      policy: { allowV3: true },
      seed: input.seed,
      keepAmount: operation.amount.subtract(fee),
      sendAmount: Amount.zero(),
    });
    if (!allocation.counter) throw new ProofValidationError('Receive outputs were not allocated');
    // cashu-ts signs and sends in stable ascending denomination order. Persist that order
    // for transaction-bound witnesses, keeping each output with its unblinding material.
    if (operation.inputProofs.some(({ id }) => isBlsKeyset(id))) {
      allocation.outputData.keep.sort((left, right) =>
        Amount.from(left.blindedMessage.amount).compareTo(right.blindedMessage.amount),
      );
    }
    const prepared: PreparedReceiveOperation = {
      ...operation,
      state: 'prepared',
      fee,
      outputData: allocation.outputData,
      revision: stored ? (stored.revision ?? 0) + 1 : 0,
      updatedAt: input.updatedAt,
    };
    assertRequest(prepared);
    if (stored) await transitionReceive(tx, stored, prepared);
    else await tx.receiveOperations.create(prepared);
    return { operation: prepared, counter: allocation.counter };
  },
);

/** Authorize the first remote submission from the persisted prepared request. */
export const beginReceiveExecution = defineTransition(
  async (
    tx,
    input: ReceiveOperationInput & { authorization?: ReceiveAuthorization },
  ): Promise<ExecutingReceiveOperation> => {
    const current = await requireReceive(tx, input.operationId);
    if (current.state !== 'prepared')
      throw new ReceiveOperationConflictError(
        current.id,
        `Cannot execute Receive in state '${current.state}'`,
      );
    // Direct execution of an older prepared child must observe the same first-swap limit.
    const source = current.source?.type === 'payment-request' ? current.source : undefined;
    const attempt = source
      ? await tx.paymentRequestReceiveAttempts.getById(source.attemptId)
      : await tx.paymentRequestReceiveAttempts.getByReceiveOperationId(current.id);
    if (attempt) await assertPaymentRequestChildLink(tx.receiveOperations, attempt, current);
    const requestOperationId = source?.requestOperationId ?? attempt?.requestOperationId;
    if (requestOperationId) {
      const parent = await tx.paymentRequestReceiveOperations.getById(requestOperationId);
      if (!parent)
        throw new ProofValidationError('Payment request receive operation was not found');
      assertPaymentRequestNetAmount(parent.amount, amountsFromReceive(current).netAmount);
    }
    assertRequest(current);
    const inactiveKeysetIds = await tx.mintMetadata.findInactiveKeysets(
      current.mintUrl,
      current.unit,
      getOutputKeysetIds(current.outputData),
      { allowV3: true },
    );
    if (inactiveKeysetIds.length > 0) {
      throw new OutputKeysetInactiveError(
        'receive',
        current.id,
        current.mintUrl,
        inactiveKeysetIds,
      );
    }
    const executing: ExecutingReceiveOperation = {
      ...current,
      state: 'executing',
      inputProofs: authorizedInputs(current, input.authorization),
      revision: (current.revision ?? 0) + 1,
      updatedAt: input.updatedAt,
    };
    await transitionReceive(tx, current, executing);
    return executing;
  },
);

/** Fence stale rejection attempts before replaying the immutable request. */
export const claimReceiveRecovery = defineTransition(
  async (tx, input: ClaimReceiveRecoveryInput): Promise<ExecutingReceiveOperation> => {
    const current = await requireReceive(tx, input.operationId);
    if (current.state !== 'executing' || (current.revision ?? 0) !== input.expectedRevision) {
      throw new ReceiveOperationConflictError(current.id);
    }
    assertRequest(current);
    const claimed = {
      ...current,
      revision: input.expectedRevision + 1,
      updatedAt: input.updatedAt,
    };
    await transitionReceive(tx, current, claimed);
    return claimed;
  },
);

/** Reconcile issuance and finalize together; incomplete evidence leaves the request unchanged. */
export const applyReceiveResult = defineTransition(
  async (tx, input: ApplyReceiveResultInput): Promise<ApplyReceiveResult | null> => {
    const current = await requireReceive(tx, input.operationId);
    if (current.state !== 'executing' && current.state !== 'finalized')
      throw new ReceiveOperationConflictError(current.id);
    if (input.expected) assertSameReceiveRequest(current, input.expected);
    const plan = assertRequest(current);
    const candidates = new Map(input.proofs.map((proof) => [proof.secret, proof]));
    if (candidates.size !== input.proofs.length)
      throw new ProofValidationError('Duplicate Receive result proofs');
    for (const proof of input.proofs) {
      assertProof(current, plan, proof);
      if (proof.createdByOperationId !== current.id || !['ready', 'spent'].includes(proof.state)) {
        throw new ProofValidationError('Invalid Receive result ownership or state');
      }
    }
    // Terminal replay never recreates proofs that were subsequently spent or removed.
    if (current.state === 'finalized')
      return { operation: current, changed: false, savedProofs: [], spentSecrets: [] };

    const stored = await tx.proofs.getProofsBySecrets(current.mintUrl, [...plan.keys()]);
    const existing = new Map(stored.map((proof) => [proof.secret, proof]));
    const complete: CoreProof[] = [];
    for (const secret of plan.keys()) {
      const candidate = candidates.get(secret);
      const local = existing.get(secret);
      if (local) {
        assertProof(current, plan, local);
        if (local.createdByOperationId != null && local.createdByOperationId !== current.id) {
          throw new ProofValidationError('Receive output belongs to another operation');
        }
      }
      // An unowned Restore proof requires matching remote evidence before it can complete Receive.
      const proof = candidate ?? (local?.createdByOperationId === current.id ? local : undefined);
      if (!proof) return null;
      complete.push(proof);
    }
    const changes = await tx.proofs.reconcileIssued({
      mintUrl: current.mintUrl,
      unit: current.unit,
      operationId: current.id,
      proofs: complete,
    });
    const finalized: FinalizedReceiveOperation = {
      ...current,
      state: 'finalized',
      revision: (current.revision ?? 0) + 1,
      updatedAt: input.updatedAt,
    };
    await transitionReceive(tx, current, finalized);
    return { operation: finalized, changed: true, ...changes };
  },
);

/** Record proven non-effect only while this recovery revision still owns the decision. */
export const failReceiveExecution = defineTransition(
  async (tx, input: FailReceiveInput): Promise<RolledBackReceiveOperation> => {
    const current = await requireReceive(tx, input.operationId);
    if (current.state !== 'executing' || (current.revision ?? 0) !== input.expectedRevision) {
      throw new ReceiveOperationConflictError(current.id);
    }
    if (input.expected) assertSameReceiveRequest(current, input.expected);
    const plan = assertRequest(current);
    if ((await tx.proofs.getProofsBySecrets(current.mintUrl, [...plan.keys()])).length > 0) {
      throw new ReceiveOperationConflictError(current.id, 'Receive has locally persisted outputs');
    }
    const failed: RolledBackReceiveOperation = {
      ...current,
      state: 'rolled_back',
      inputProofs: current.inputProofs.map(withoutV3Witness),
      revision: input.expectedRevision + 1,
      updatedAt: input.updatedAt,
      error: input.error,
    };
    await transitionReceive(tx, current, failed);
    return failed;
  },
);

/** Cancel only an unsubmitted request; committed output positions remain consumed. */
export const cancelReceive = defineTransition(
  async (
    tx,
    input: ReceiveOperationInput & { reason: string },
  ): Promise<RolledBackReceiveOperation | null> => {
    const current = await requireReceive(tx, input.operationId);
    if (current.state === 'init') {
      await tx.receiveOperations.delete(current.id);
      return null;
    }
    if (current.state !== 'prepared')
      throw new ReceiveOperationConflictError(
        current.id,
        `Cannot rollback operation in state ${current.state}`,
      );
    const cancelled: RolledBackReceiveOperation = {
      ...current,
      state: 'rolled_back',
      revision: (current.revision ?? 0) + 1,
      updatedAt: input.updatedAt,
      error: input.reason,
    };
    await transitionReceive(tx, current, cancelled);
    return cancelled;
  },
);

/** Remove an abandoned legacy draft only if it is still in init. */
export const cleanupReceiveInit = defineTransition(
  async (tx, operationId: string): Promise<void> => {
    const current = await tx.receiveOperations.getById(operationId);
    if (current?.state !== 'init') return;
    const attempt =
      current.source?.type === 'payment-request'
        ? await tx.paymentRequestReceiveAttempts.getById(current.source.attemptId)
        : await tx.paymentRequestReceiveAttempts.getByReceiveOperationId(operationId);
    if (attempt && attempt.state !== 'rejected' && attempt.state !== 'finalized') return;
    await tx.receiveOperations.delete(operationId);
  },
);

async function requireReceive(tx: CoreTransaction, operationId: string): Promise<ReceiveOperation> {
  const current = await tx.receiveOperations.getById(operationId);
  if (!current)
    throw new ReceiveOperationConflictError(operationId, `Operation ${operationId} not found`);
  return current;
}

async function transitionReceive(
  tx: CoreTransaction,
  current: ReceiveOperation,
  next: ReceiveOperation,
): Promise<void> {
  if (
    !(await tx.receiveOperations.transition({
      operationId: current.id,
      expectedState: current.state,
      expectedRevision: current.revision ?? 0,
      next,
    }))
  ) {
    throw new ReceiveOperationConflictError(current.id);
  }
}

function assertRequest(operation: PreparedOrLaterOperation) {
  const { keepSecrets, sendSecrets } = getSecretsFromSerializedOutputData(operation.outputData);
  const outputs = operation.outputData.keep;
  if (
    !operation.inputProofs.length ||
    new Set(operation.inputProofs.map((proof) => proof.secret)).size !==
      operation.inputProofs.length ||
    !sumProofs(operation.inputProofs).equals(operation.amount) ||
    !outputs.length ||
    new Set(outputs.map((output) => output.blindedMessage.B_)).size !== outputs.length ||
    outputs.some(
      (output) =>
        !output.blindedMessage.B_ ||
        !output.blindedMessage.id ||
        Amount.from(output.blindedMessage.amount).isZero() ||
        output.blindedMessage.id !== outputs[0]!.blindedMessage.id,
    ) ||
    sendSecrets.length ||
    new Set(keepSecrets).size !== outputs.length ||
    !Amount.sum(outputs.map((output) => output.blindedMessage.amount)).equals(
      operation.amount.subtract(operation.fee),
    )
  )
    throw new ProofValidationError('Invalid persisted Receive request');
  return new Map(outputs.map((output, i) => [keepSecrets[i]!, output]));
}

function assertProof(
  operation: PreparedOrLaterOperation,
  plan: ReturnType<typeof assertRequest>,
  proof: CoreProof,
) {
  const output = plan.get(proof.secret);
  if (
    !output ||
    output.blindedMessage.id !== proof.id ||
    !sameSpendInfo(proof.spend_info, output.spendInfo) ||
    !Amount.from(output.blindedMessage.amount).equals(proof.amount) ||
    !proof.C ||
    proof.mintUrl !== operation.mintUrl ||
    normalizeUnit(proof.unit) !== normalizeUnit(operation.unit)
  ) {
    throw new ProofValidationError('Receive proof does not match its persisted output allocation');
  }
}
