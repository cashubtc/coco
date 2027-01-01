import { isBlsKeyset } from '@cashu/cashu-ts';
import { ProofValidationError, ReceiveOperationConflictError } from '@core/models/Error.ts';
import { signSwapWitnesses, swapPreview, withSwapWitnesses, type SwapWitnesses } from '../Swap.ts';
import type { PreparedOrLaterOperation, PreparedReceiveOperation } from './ReceiveOperation.ts';

export interface ReceiveAuthorization {
  expected: PreparedReceiveOperation;
  witnesses: SwapWitnesses;
}

/** Sign with the prepared bearer keys without seed, network or counter access. */
export async function signReceiveSwap(
  expected: PreparedReceiveOperation,
): Promise<ReceiveAuthorization | undefined> {
  if (!expected.inputProofs.some(({ id }) => isBlsKeyset(id))) return;
  const preview = swapPreview(expected.inputProofs, expected.outputData);
  if (!preview.fees.equals(expected.fee)) throw new ProofValidationError('Invalid Receive fee');
  const witnesses = await signSwapWitnesses(expected.mintUrl, expected.unit, preview);
  return { expected, witnesses };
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
    if (
      (current.revision ?? 0) !== (authorization.expected.revision ?? 0) ||
      authorization.witnesses.length !== current.inputProofs.length
    )
      throw new ReceiveOperationConflictError(current.id);
  }
  // A definitive rejection can leave inputs unspent. Only the wire request omits their keys.
  return withSwapWitnesses(current.inputProofs, authorization?.witnesses);
}
