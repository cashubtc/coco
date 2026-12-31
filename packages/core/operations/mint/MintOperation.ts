/**
 * State machine for mint operations:
 *
 * prepare -> pending -> executing -> finalized
 *               |           |
 *               +-----------+-----> failed
 *
 * - init: Legacy quote-bound intent without outputs, cleaned up during recovery
 * - pending: The output plan, counter allocation and exclusive quote reservation are committed
 * - executing: Exact issuance authorized, retaining the reservation through recovery
 * - finalized: Exact output proofs and local issuance committed atomically
 * - failed: Operation reached a terminal non-issued state (for example, invalid quote data)
 */
export type MintOperationState = 'init' | 'pending' | 'executing' | 'finalized' | 'failed';

import type { Amount } from '@cashu/cashu-ts';
import type { SerializedOutputData } from '../../utils';
import { getSecretsFromSerializedOutputData } from '../../utils';
import type { MintMethod, MintMethodMeta } from './MintMethodHandler';
import { normalizeUnit, type UnitAmount } from '../../amounts.ts';

interface MintOperationBase<M extends MintMethod = MintMethod> extends MintMethodMeta<M> {
  id: string;
  mintUrl: string;
  /** Local lifecycle creation time as Unix milliseconds. */
  createdAt: number;
  /** Local lifecycle update time as Unix milliseconds. */
  updatedAt: number;
  error?: string;
  terminalFailure?: MintOperationFailure;
}

export interface MintOperationFailure {
  reason: string;
  code?: string;
  retryable?: boolean;
  /** Local failure observation time as Unix milliseconds. */
  observedAt: number;
}

interface MintIntentData {
  amount: Amount;
  unit: string;
}

interface MintQuoteSnapshot {
  quoteId: string;
  request: string;
  /**
   * Mint-advertised payment deadline in Unix seconds. Mint Quote claimability and observation
   * treat `null` or `0` as no advertised expiry; Mint Swap currently treats only `null` that way.
   */
  expiry: number | null;
  pubkey?: string;
}

interface PendingData {
  outputData: SerializedOutputData;
}

export interface InitMintOperation<M extends MintMethod = MintMethod>
  extends MintOperationBase<M>, MintIntentData {
  state: 'init';
  quoteId: string;
}

export interface PendingMintOperation<M extends MintMethod = MintMethod>
  extends MintOperationBase<M>, MintIntentData, MintQuoteSnapshot, PendingData {
  state: 'pending';
}

export interface ExecutingMintOperation<M extends MintMethod = MintMethod>
  extends MintOperationBase<M>, MintIntentData, MintQuoteSnapshot, PendingData {
  state: 'executing';
}

export interface FinalizedMintOperation<M extends MintMethod = MintMethod>
  extends MintOperationBase<M>, MintIntentData, MintQuoteSnapshot, PendingData {
  state: 'finalized';
}

export interface FailedMintOperation<M extends MintMethod = MintMethod>
  extends MintOperationBase<M>, MintIntentData, MintQuoteSnapshot, PendingData {
  state: 'failed';
}

export type MintOperation<M extends MintMethod = MintMethod> =
  | InitMintOperation<M>
  | PendingMintOperation<M>
  | ExecutingMintOperation<M>
  | FinalizedMintOperation<M>
  | FailedMintOperation<M>;

export type PendingOrLaterOperation<M extends MintMethod = MintMethod> =
  | PendingMintOperation<M>
  | ExecutingMintOperation<M>
  | FinalizedMintOperation<M>
  | FailedMintOperation<M>;

export type TerminalMintOperation<M extends MintMethod = MintMethod> =
  | FinalizedMintOperation<M>
  | FailedMintOperation<M>;

export function hasPendingData<M extends MintMethod>(
  op: MintOperation<M>,
): op is PendingOrLaterOperation<M> {
  return op.state !== 'init';
}

export function isTerminalOperation<M extends MintMethod>(
  op: MintOperation<M>,
): op is TerminalMintOperation<M> {
  return op.state === 'finalized' || op.state === 'failed';
}

export function getOutputProofSecrets<M extends MintMethod>(
  op: PendingOrLaterOperation<M>,
): string[] {
  const { keepSecrets, sendSecrets } = getSecretsFromSerializedOutputData(op.outputData);
  return [...keepSecrets, ...sendSecrets];
}

export function createMintOperation<M extends MintMethod>(
  id: string,
  mintUrl: string,
  meta: MintMethodMeta<M>,
  intent: UnitAmount,
  options: { quoteId: string },
): InitMintOperation<M> {
  const now = Date.now();
  return {
    ...meta,
    ...intent,
    amount: intent.amount,
    unit: normalizeUnit(intent.unit),
    quoteId: options.quoteId,
    id,
    state: 'init',
    mintUrl,
    createdAt: now,
    updatedAt: now,
  };
}

/** Only the first submission can establish non-issuance from these NUT-00 codes (ADR-0018). */
export function isDefinitiveKeysetRejection(code: string | undefined): boolean {
  return code === '12001' || code === '12002' || code === '12003';
}

/** Keep other terminal failures, including invalid quote identity, out of replacement claims. */
export function canReplaceMint(operation: MintOperation): boolean {
  const failure = operation.terminalFailure;
  return (
    operation.state === 'failed' &&
    failure?.retryable === true &&
    (failure.code === 'output_keyset_inactive' || isDefinitiveKeysetRejection(failure.code))
  );
}
