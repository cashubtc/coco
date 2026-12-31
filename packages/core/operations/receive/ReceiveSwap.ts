import { ReceiveOperationConflictError } from '@core/models/Error.ts';
import { signKeepSwap, withKeepSwapWitnesses } from '../KeepSwap.ts';
import type { PreparedOrLaterOperation, PreparedReceiveOperation } from './ReceiveOperation.ts';

export interface ReceiveAuthorization {
  expected: PreparedReceiveOperation;
  witnesses: Record<string, string>;
}

export async function signReceiveSwap(
  expected: PreparedReceiveOperation,
): Promise<ReceiveAuthorization | undefined> {
  const witnesses = await signKeepSwap(expected, expected.fee);
  if (witnesses) return { expected, witnesses };
}

/** Compare the ordered persisted material as read from the same store, excluding lifecycle data. */
export function assertSameReceiveRequest(
  current: PreparedOrLaterOperation,
  expected: PreparedOrLaterOperation,
) {
  if (
    current.id !== expected.id ||
    current.mintUrl !== expected.mintUrl ||
    current.unit !== expected.unit ||
    !current.amount.equals(expected.amount) ||
    !current.fee.equals(expected.fee) ||
    JSON.stringify(current.inputProofs) !== JSON.stringify(expected.inputProofs) ||
    JSON.stringify(current.outputData) !== JSON.stringify(expected.outputData)
  )
    throw new ReceiveOperationConflictError(current.id);
}

export function authorizedInputs(
  current: PreparedReceiveOperation,
  authorization?: ReceiveAuthorization,
) {
  if (authorization) {
    assertSameReceiveRequest(current, authorization.expected);
    if ((current.revision ?? 0) !== (authorization.expected.revision ?? 0))
      throw new ReceiveOperationConflictError(current.id);
  }
  return withKeepSwapWitnesses(current.inputProofs, authorization?.witnesses);
}
