import {
  Amount,
  isBlsKeyset,
  Mint,
  sumProofs,
  type Proof,
  type SwapPreview,
} from '@cashu/cashu-ts';
import { createStrictWallet } from '@core/infra/StrictWallet.ts';
import { ProofValidationError } from '@core/models/Error.ts';
import { deserializeOutputData, type SerializedOutputData } from '@core/utils.ts';

/** Receive and Send reclaim both exchange the supplied proofs entirely for Wallet outputs. */
export interface KeepSwapRequest {
  mintUrl: string;
  unit: string;
  inputProofs: Proof[];
  outputData: SerializedOutputData;
}

/** Match cashu-ts's stable wire order before committing a new transaction-bound output plan. */
export function orderKeepOutputs(inputs: readonly Proof[], outputs: SerializedOutputData): void {
  if (inputs.some(({ id }) => isBlsKeyset(id))) {
    outputs.keep.sort((left, right) =>
      Amount.from(left.blindedMessage.amount).compareTo(right.blindedMessage.amount),
    );
  }
}

/** A v3 witness authorizes only its original Swap. Legacy P2PK signatures remain valid. */
export function withoutV3Witness(proof: Proof): Proof {
  if (!isBlsKeyset(proof.id)) return proof;
  const { witness: _, ...input } = proof;
  return input;
}

/** Signing and submission must use the same inputs, output order and fee. */
export function keepSwapPreview(request: KeepSwapRequest): SwapPreview {
  const { keep: keepOutputs, send } = deserializeOutputData(request.outputData);
  const keysetId = keepOutputs[0]?.blindedMessage.id;
  if (send.length || !keysetId || keepOutputs.some((o) => o.blindedMessage.id !== keysetId)) {
    throw new ProofValidationError('Swap requires only keep outputs from a single keyset');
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

/** Sign only v3 inputs using their bearer keys, without seed, network or counter access. */
export async function signKeepSwap(
  request: KeepSwapRequest,
  expectedFee?: Amount,
): Promise<Record<string, string> | undefined> {
  if (!request.inputProofs.some(({ id }) => isBlsKeyset(id))) return;
  const preview = keepSwapPreview(request);
  if (expectedFee && !preview.fees.equals(expectedFee))
    throw new ProofValidationError('Invalid swap fee');
  const wallet = createStrictWallet(new Mint(request.mintUrl), { unit: request.unit });
  preview.inputs = preview.inputs.map(withoutV3Witness);
  const signed = await wallet.signSwapPreview(preview).catch(() => {
    throw new ProofValidationError('Unable to sign swap');
  });
  const witnesses: Record<string, string> = {};
  for (const { id, secret, witness } of signed.inputs) {
    if (!isBlsKeyset(id)) continue;
    if (typeof witness !== 'string' || !witness)
      throw new ProofValidationError('Missing v3 swap authorization');
    witnesses[secret] = witness;
  }
  return witnesses;
}

/** Never fall back to a witness from an earlier transaction or overwrite a legacy witness. */
export function withKeepSwapWitnesses(
  inputs: Proof[],
  witnesses?: Record<string, string>,
): Proof[] {
  return inputs.map((proof) => {
    if (!isBlsKeyset(proof.id)) return proof;
    const witness = witnesses?.[proof.secret];
    if (typeof witness !== 'string' || !witness)
      throw new ProofValidationError('Missing v3 swap authorization');
    return { ...proof, witness };
  });
}
