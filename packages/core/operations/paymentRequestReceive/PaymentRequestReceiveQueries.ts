import { PaymentRequestError } from '@core/models/Error.ts';
import type {
  PaymentRequestReceiveAttemptRepository,
  PaymentRequestReceiveOperationRepository,
} from '@core/repositories';
import type {
  PaymentRequestReceiveAttempt,
  ParsedPaymentRequestPayload,
  PaymentRequestReceiveOperation,
  PaymentRequestReceiveSource,
} from './PaymentRequestReceiveOperation.ts';
import type { ReceiveOperation } from '../receive/ReceiveOperation.ts';

/** Old wallets can have only one side of the link. Never adopt another payment's child. */
export async function assertPaymentRequestChildLink(
  children: { getById(id: string): Promise<ReceiveOperation | null> },
  attempt: PaymentRequestReceiveAttempt,
  child: ReceiveOperation,
) {
  const source = child.source;
  if (
    source?.type === 'payment-request' &&
    (source.attemptId !== attempt.id || source.requestOperationId !== attempt.requestOperationId)
  ) {
    throw new PaymentRequestError('Receive child belongs to a different payment request attempt');
  }
  if (
    attempt.receiveOperationId &&
    attempt.receiveOperationId !== child.id &&
    (await children.getById(attempt.receiveOperationId))
  ) {
    throw new PaymentRequestError('Payment request attempt is linked to another Receive child');
  }
}

type DeliveryReader = {
  paymentRequestReceiveOperations: Pick<
    PaymentRequestReceiveOperationRepository,
    'getById' | 'getActiveByRequestId'
  >;
  paymentRequestReceiveAttempts: Pick<
    PaymentRequestReceiveAttemptRepository,
    'getByTransportMessageId' | 'getByRequestIdAndPayloadHash' | 'getByPayloadHash'
  >;
};

export type PaymentRequestDelivery = {
  operationId?: string;
  payload: ParsedPaymentRequestPayload;
  source?: PaymentRequestReceiveSource;
  payloadHash: string;
};

async function loadOperation(reader: DeliveryReader, id: string) {
  const operation = await reader.paymentRequestReceiveOperations.getById(id);
  if (!operation)
    throw new PaymentRequestError(`Payment request receive operation ${id} not found`);
  return operation;
}

async function locateByMessage(
  reader: DeliveryReader,
  { operationId, payloadHash }: PaymentRequestDelivery,
  messageId: string,
) {
  const existing = await reader.paymentRequestReceiveAttempts.getByTransportMessageId(messageId);
  if (!existing) return null;
  if (operationId !== undefined && existing.requestOperationId !== operationId) {
    throw new PaymentRequestError(
      `Transport message ${messageId} belongs to another payment request receive operation`,
    );
  }
  if (existing.payloadHash !== payloadHash) {
    throw new PaymentRequestError(`Transport message ${messageId} belongs to a different payload`);
  }
  return { operation: await loadOperation(reader, existing.requestOperationId), existing };
}

async function locateByPayload(
  reader: DeliveryReader,
  { operationId, payloadHash, payload }: PaymentRequestDelivery,
) {
  const attempts = reader.paymentRequestReceiveAttempts;
  let operation: PaymentRequestReceiveOperation;
  if (operationId !== undefined) {
    operation = await loadOperation(reader, operationId);
  } else {
    if (!payload.id)
      throw new PaymentRequestError('Payment request payload id is required for ingestion');
    // A settled replay belongs to the original request, even after its public ID was reused.
    const existing = await attempts.getByRequestIdAndPayloadHash(payload.id, payloadHash);
    if (existing?.state === 'finalized') {
      return { operation: await loadOperation(reader, existing.requestOperationId), existing };
    }
    const active = await reader.paymentRequestReceiveOperations.getActiveByRequestId(payload.id);
    if (!active.length) {
      // Another session can settle a single-use request between the two preflight reads.
      const latest = await attempts.getByRequestIdAndPayloadHash(payload.id, payloadHash);
      if (!latest) return null;
      return {
        operation: await loadOperation(reader, latest.requestOperationId),
        existing: latest,
      };
    }
    if (active.length > 1)
      throw new PaymentRequestError(`Multiple active payment requests found for id ${payload.id}`);
    operation = active[0]!;
  }
  return { operation, existing: await attempts.getByPayloadHash(operation.id, payloadHash) };
}

export async function locateDelivery(reader: DeliveryReader, input: PaymentRequestDelivery) {
  const messageId = input.source?.transportMessageId;
  const byMessage = messageId ? await locateByMessage(reader, input, messageId) : null;
  if (byMessage) return byMessage;

  const byPayload = await locateByPayload(reader, input);
  // Fresh deliveries recheck both identities in the acceptance transaction. Before returning
  // a read-only result, give a message ID bound during the payload lookup the same precedence.
  if (byPayload && !byPayload.existing) return byPayload;
  if (messageId && byPayload?.existing?.transportMessageId !== messageId) {
    const latest = await locateByMessage(reader, input, messageId);
    if (latest) return latest;
  }
  if (!byPayload)
    throw new PaymentRequestError(`No active payment request found for id ${input.payload.id}`);
  return byPayload;
}
