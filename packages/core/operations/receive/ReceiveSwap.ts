import {
  Amount,
  isBlsKeyset,
  sumProofs,
  Mint,
  type Proof,
  type SwapPreview,
} from '@cashu/cashu-ts';
import { createStrictWallet } from '@core/infra/StrictWallet.ts';
import { ProofValidationError, ReceiveOperationConflictError } from '@core/models/Error.ts';
import { deserializeOutputData } from '@core/utils.ts';
import type { PreparedOrLaterOperation, PreparedReceiveOperation } from './ReceiveOperation.ts';
import type { ReceiveRequest } from './ReceiveRemote.ts';

/** A v3 witness authorizes only its original Swap. Legacy P2PK signatures remain valid. */
export function withoutV3Witness(proof: Proof): Proof {
  if (!isBlsKeyset(proof.id)) return proof;
  const { witness: _, ...input } = proof;
  return input;
}

/** Both SDK calls must see the same inputs and outputs, including cashu-ts's stable wire sort. */
export function receiveSwapPreview(request: ReceiveRequest): SwapPreview {
  const keepOutputs = deserializeOutputData(request.outputData).keep;
  const keysetId = keepOutputs[0]?.blindedMessage.id;
  if (!keysetId || keepOutputs.some((output) => output.blindedMessage.id !== keysetId)) {
    throw new ProofValidationError('Receive outputs must use a single non-empty keyset');
  }
  const amount = Amount.sum(keepOutputs.map((output) => output.blindedMessage.amount));
  return {
    inputs: request.inputProofs,
    keepOutputs,
    sendTotal: Amount.zero(),
    amount,
    fees: sumProofs(request.inputProofs).subtract(amount),
  };
}

export interface ReceiveAuthorization {
  expected: PreparedReceiveOperation;
  witnesses: Proof['witness'][];
}

/** Sign with the prepared bearer keys without seed, network or counter access. */
export async function signReceiveSwap(
  expected: PreparedReceiveOperation,
): Promise<ReceiveAuthorization | undefined> {
  if (!expected.inputProofs.some(({ id }) => isBlsKeyset(id))) return;
  const preview = receiveSwapPreview(expected);
  if (!preview.fees.equals(expected.fee)) throw new ProofValidationError('Invalid Receive fee');
  const wallet = createStrictWallet(new Mint(expected.mintUrl), { unit: expected.unit });
  preview.inputs = preview.inputs.map(withoutV3Witness);
  try {
    const signed = await wallet.signSwapPreview(preview);
    return { expected, witnesses: signed.inputs.map((proof) => proof.witness) };
  } catch {
    throw new ProofValidationError('Unable to sign Receive swap');
  }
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
  return current.inputProofs.map((proof, index) => {
    if (!isBlsKeyset(proof.id)) return proof;
    const witness = authorization?.witnesses[index];
    if (typeof witness !== 'string' || !witness)
      throw new ProofValidationError('Missing Receive swap authorization');
    // A definitive rejection can leave this input unspent. Only the wire request omits its key.
    return { ...proof, witness };
  });
}
