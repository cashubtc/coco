import {
  Amount,
  isBlsKeyset,
  type Keys,
  type Mint,
  type Proof,
  type Wallet,
} from '@cashu/cashu-ts';
import { normalizeUnit } from '@core/amounts.ts';
import type { MintMetadata } from '@core/mints/MintMetadata.ts';
import { ProofValidationError } from '@core/models/Error.ts';
import { keepSwapPreview, type KeepSwapRequest } from '@core/operations/KeepSwap.ts';
import { normalizeKeysetUnit } from '@core/proofs/KeysetSelection.ts';
import { deserializeOutputData, type SerializedOutputData } from '@core/utils.ts';

/** Submit committed wire fields only. completeSwap can otherwise sign missing witnesses. */
export async function submitKeepSwap(
  wallet: Wallet,
  mintUrl: string,
  unit: string,
  request: KeepSwapRequest,
): Promise<Proof[]> {
  if (request.mintUrl !== mintUrl || normalizeUnit(request.unit) !== normalizeUnit(unit)) {
    throw new ProofValidationError('Swap request has a different mint or unit');
  }
  const preview = keepSwapPreview(request);
  preview.inputs = request.inputProofs.map(({ id, amount, secret, C, witness }) => {
    if (isBlsKeyset(id) && (typeof witness !== 'string' || !witness))
      throw new ProofValidationError('Missing persisted v3 swap witness');
    return { id, amount, secret, C, witness };
  });
  return (await wallet.completeSwap(preview)).keep;
}

/** Unblind every signed output. The caller decides how to handle partial or spent results. */
export async function restoreKeepOutputs(
  mint: Mint,
  metadata: MintMetadata,
  unit: string,
  serialized: SerializedOutputData,
): Promise<Proof[]> {
  const { keep, send } = deserializeOutputData(serialized);
  if (!keep.length || send.length) throw new ProofValidationError('Invalid keep output plan');
  const planned = new Map(keep.map((output) => [output.blindedMessage.B_, output]));
  if (planned.size !== keep.length) throw new ProofValidationError('Duplicate planned output');
  const result = await mint.restore({ outputs: keep.map((output) => output.blindedMessage) });
  if (result.outputs.length !== result.signatures.length)
    throw new ProofValidationError('Mismatched Restore arrays');
  return result.outputs.map((message, index) => {
    const output = planned.get(message.B_);
    if (!output)
      throw new ProofValidationError('Restore returned an unexpected or duplicate output');
    planned.delete(message.B_);
    const signature = result.signatures[index]!;
    if (
      message.id !== output.blindedMessage.id ||
      !Amount.from(message.amount).equals(output.blindedMessage.amount) ||
      signature.id !== output.blindedMessage.id ||
      !Amount.from(signature.amount).equals(output.blindedMessage.amount)
    ) {
      throw new ProofValidationError('Restore signature does not match the persisted output');
    }
    const keyset = metadata.keysets.find((keyset) => keyset.id === signature.id);
    if (!keyset || normalizeKeysetUnit(keyset.unit) !== normalizeUnit(unit)) {
      throw new ProofValidationError('Swap output keyset is missing or has a different unit');
    }
    return output.toProof(signature, { id: keyset.id, keys: keyset.keypairs as Keys });
  });
}
