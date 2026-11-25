import type { Amount, PaymentRequestPayload, Proof } from '@cashu/cashu-ts';
import { PaymentRequestError } from '@core/models/Error.ts';
import type { PreparedOrLaterOperation } from '../receive/ReceiveOperation.ts';

export type PaymentRequestReceiveState = 'active' | 'completed' | 'cancelled';

export type PaymentRequestReceiveAttemptState =
  | 'received'
  | 'validating'
  | 'receiving'
  | 'finalized'
  | 'rejected';

export type PaymentRequestReceiveTransport = 'inband' | 'nostr' | 'post';

export type PaymentRequestReceiveSource = {
  transport: PaymentRequestReceiveTransport;
  transportMessageId?: string;
  senderPubkey?: string;
};

export interface PaymentRequestReceiveOperation {
  id: string;
  requestId?: string;
  encodedRequest: string;
  state: PaymentRequestReceiveState;
  transport: PaymentRequestReceiveTransport;
  amount: Amount;
  unit: string;
  mints: string[];
  singleUse: boolean;
  description?: string;
  createdAt: number;
  updatedAt: number;
  error?: string;
  completedAt?: number;
}

export interface PaymentRequestReceiveAttempt {
  id: string;
  requestOperationId: string;
  requestId?: string;
  transport: PaymentRequestReceiveTransport;
  transportMessageId?: string;
  payloadHash: string;
  senderPubkey?: string;
  memo?: string;
  mintUrl: string;
  unit: string;
  grossAmount: Amount;
  fee?: Amount;
  netAmount?: Amount;
  receiveOperationId?: string;
  state: PaymentRequestReceiveAttemptState;
  error?: string;
  payload?: PaymentRequestPayload;
  createdAt: number;
  updatedAt: number;
}

export type ParsedPaymentRequestPayload = {
  id?: string;
  memo?: string;
  mint: string;
  unit: string;
  proofs: Proof[];
};

/** A rejected delivery leaves a single-use request available for another payment. */
export function singleUseClaimConflict(
  attempts: PaymentRequestReceiveAttempt[],
  resumingAttemptId?: string,
): { kind: 'paid' | 'inFlight'; message: string } | undefined {
  const blocking = attempts.find(
    (attempt) => attempt.id !== resumingAttemptId && attempt.state !== 'rejected',
  );
  if (!blocking) return;
  return blocking.state === 'finalized'
    ? { kind: 'paid', message: 'Single-use payment request has already been paid' }
    : { kind: 'inFlight', message: 'Single-use payment request has an in-flight claim' };
}

export function amountsFromReceive(receive: PreparedOrLaterOperation) {
  return { fee: receive.fee, netAmount: receive.amount.subtract(receive.fee) };
}

/** Incoming Coco requests currently advertise no supported-method fee. */
export function assertPaymentRequestNetAmount(requested: Amount, net: Amount): void {
  if (net.lessThan(requested))
    throw new PaymentRequestError(
      'Payment request net amount after input fees is below requested amount',
    );
}
