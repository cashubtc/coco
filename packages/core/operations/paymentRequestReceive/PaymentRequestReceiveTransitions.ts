import type { Amount } from '@cashu/cashu-ts';
import { OperationInProgressError, PaymentRequestError } from '@core/models/Error.ts';
import type { CoreTransaction } from '@core/transactions/CoreTransaction.ts';
import { defineTransition } from '@core/transactions/Transition.ts';
import { singleUseClaimConflict } from './PaymentRequestReceiveOperation.ts';
import type {
  PaymentRequestReceiveAttempt,
  PaymentRequestReceiveOperation,
} from './PaymentRequestReceiveOperation.ts';
import { locateDelivery, type PaymentRequestDelivery } from './PaymentRequestReceiveQueries.ts';

export const createPaymentRequestReceive = defineTransition(
  async (tx, operation: PaymentRequestReceiveOperation & { requestId: string }) => {
    const active = await tx.paymentRequestReceiveOperations.getActiveByRequestId(
      operation.requestId,
    );
    if (active.length) return false;
    for (const mintUrl of operation.mints) await tx.mintMetadata.assertTrusted(mintUrl);
    await tx.paymentRequestReceiveOperations.create(operation);
    return true;
  },
);

type CancelInput = { operationId: string; reason?: string; updatedAt: number };

async function saveCancellation(
  tx: CoreTransaction,
  operation: PaymentRequestReceiveOperation,
  { reason, updatedAt }: CancelInput,
): Promise<PaymentRequestReceiveOperation> {
  const cancelled = { ...operation, state: 'cancelled' as const, error: reason, updatedAt };
  await tx.paymentRequestReceiveOperations.update(cancelled);
  return cancelled;
}

export const cancelPaymentRequestReceive = defineTransition(async (tx, input: CancelInput) => {
  const operation = await tx.paymentRequestReceiveOperations.getById(input.operationId);
  if (!operation) {
    throw new PaymentRequestError(
      `Payment request receive operation ${input.operationId} not found`,
    );
  }
  if (operation.state !== 'active') {
    throw new PaymentRequestError(
      `Cannot cancel payment request receive operation in state '${operation.state}'`,
    );
  }
  return saveCancellation(tx, operation, input);
});

export const cancelAfterActivationFailure = defineTransition(async (tx, input: CancelInput) => {
  const operation = await tx.paymentRequestReceiveOperations.getById(input.operationId);
  if (operation?.state !== 'active') return null;
  const attempts = await tx.paymentRequestReceiveAttempts.getByRequestOperationId(operation.id);
  if (attempts.some((attempt) => attempt.state !== 'rejected')) return null;
  return saveCancellation(tx, operation, input);
});

type AcceptDeliveryInput = PaymentRequestDelivery & {
  expectedOperationId: string;
  grossAmount: Amount;
  attemptId: string;
  now: number;
};

type Delivery = {
  operation: PaymentRequestReceiveOperation;
  attempt: PaymentRequestReceiveAttempt;
};

type AcceptDeliveryResult =
  | { kind: 'requestChanged'; operationId: string }
  | ({ kind: 'stored' } & Delivery)
  | ({ kind: 'accepted' } & Delivery);

export const acceptPaymentRequestDelivery = defineTransition(
  async (tx, input: AcceptDeliveryInput): Promise<AcceptDeliveryResult> => {
    const { operation, existing } = await locateDelivery(tx, input);
    if (existing) return { kind: 'stored', operation, attempt: existing };
    if (operation.state !== 'active') {
      throw new PaymentRequestError(
        `Cannot claim payload for payment request receive operation in state '${operation.state}'`,
      );
    }
    if (operation.id !== input.expectedOperationId) {
      return { kind: 'requestChanged', operationId: operation.id };
    }

    const { source, payload, now } = input;
    const attempts = tx.paymentRequestReceiveAttempts;
    const prior = operation.singleUse ? await attempts.getByRequestOperationId(operation.id) : [];
    const conflict = singleUseClaimConflict(prior);
    if (conflict?.kind === 'inFlight') throw new OperationInProgressError(operation.id);
    const attempt: PaymentRequestReceiveAttempt = {
      id: input.attemptId,
      requestOperationId: operation.id,
      requestId: payload.id,
      transport: source?.transport ?? operation.transport,
      transportMessageId: source?.transportMessageId,
      senderPubkey: source?.senderPubkey,
      payloadHash: input.payloadHash,
      memo: payload.memo,
      mintUrl: payload.mint,
      unit: payload.unit,
      grossAmount: input.grossAmount,
      createdAt: now,
      updatedAt: now,
      ...(conflict
        ? { state: 'rejected', error: conflict.message }
        : { state: 'received', payload }),
    };
    await attempts.create(attempt);
    return { kind: conflict ? 'stored' : 'accepted', operation, attempt };
  },
);
