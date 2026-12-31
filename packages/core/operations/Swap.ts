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

/** Rehydrate the same preview for signing and dispatch. cashu-ts stably sorts keep then send by denomination. */
export function swapPreview(inputs: Proof[], plan: SerializedOutputData): SwapPreview {
  const { keep, send } = deserializeOutputData(plan);
  const outputs = [...keep, ...send];
  const id = outputs[0]?.blindedMessage.id;
  if (!id || outputs.some((output) => output.blindedMessage.id !== id))
    throw new ProofValidationError('Swap outputs must use a single non-empty keyset');
  const keepTotal = Amount.sum(keep.map((output) => output.blindedMessage.amount));
  const sendTotal = Amount.sum(send.map((output) => output.blindedMessage.amount));
  return {
    inputs,
    keepOutputs: keep,
    sendOutputs: send,
    sendTotal,
    amount: send.length ? sendTotal : keepTotal,
    fees: sumProofs(inputs).subtract(keepTotal.add(sendTotal)),
  };
}

/** A v3 witness authorizes only its original Swap. Legacy P2PK signatures remain valid. */
export function withoutV3Witness(proof: Proof): Proof {
  if (!isBlsKeyset(proof.id)) return proof;
  const { witness: _, ...input } = proof;
  return input;
}

/** Sign only with local bearer keys, outside any retryable Wallet transaction. */
export async function signSwapInputs(mintUrl: string, unit: string, preview: SwapPreview) {
  const wallet = createStrictWallet(new Mint(mintUrl), { unit });
  try {
    const signed = await wallet.signSwapPreview({
      ...preview,
      inputs: preview.inputs.map(withoutV3Witness),
    });
    return signed.inputs;
  } catch {
    // SDK failures can include caller-supplied key material.
    throw new ProofValidationError('Unable to sign Swap');
  }
}

/** completeSwap can sign missing witnesses. Give it only the committed wire fields. */
export function swapWireInput({ id, amount, secret, C, witness }: Proof): Proof {
  if (isBlsKeyset(id) && (typeof witness !== 'string' || !witness))
    throw new ProofValidationError('Missing persisted Swap witness');
  return { id, amount, secret, C, witness };
}
