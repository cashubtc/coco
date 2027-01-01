import {
  Amount,
  getP2PKWitnessSignatures,
  hashToCurveHex,
  hexToBytes,
  isBlsKeyset,
  schnorrVerifyDigest,
  taggedHash,
  type Proof,
} from '@cashu/cashu-ts';
import { numberToBytesBE } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { ProofValidationError } from '@core/models/Error.ts';
import type { SendSwapPlan } from './SendOperation.ts';
import { sendSwapInputs } from './SendSwap.ts';

function record(tag: number, value: Uint8Array) {
  return concatBytes(Uint8Array.of(tag), numberToBytesBE(value.length, 2), value);
}

function amountAndKeyset(amount: Amount, id: string) {
  const value = amount.toBigInt();
  const bytes =
    value === 0n
      ? new Uint8Array()
      : numberToBytesBE(value, Math.ceil(value.toString(16).length / 2));
  // Mixed Swaps can contain historical keyset IDs in the original text encoding.
  const keyset = /^(?:[0-9a-f]{2})+$/i.test(id) ? hexToBytes(id) : utf8ToBytes(id);
  return concatBytes(record(1, bytes), record(2, keyset));
}

/**
 * cashu-ts accepts a supplied witness verbatim. Check the original bearer signatures against
 * the NUT-00 Swap transcript before replay, without giving a signer access to the bearer keys.
 * The SDK orders inputs as supplied and stably sorts keep then send by denomination.
 */
export function sendReplayInputs(plan: SendSwapPlan, owned: Proof[]): Proof[] {
  const inputs = sendSwapInputs(plan, owned);
  if (!inputs.some(({ id }) => isBlsKeyset(id))) return inputs;
  const records = inputs.map(({ amount, id, secret, C }) =>
    record(
      0x11,
      concatBytes(
        amountAndKeyset(amount, id),
        record(3, hexToBytes(hashToCurveHex(secret, id))),
        record(4, hexToBytes(C)),
      ),
    ),
  );
  const outputs = [...plan.keep, ...plan.send]
    .map(({ blindedMessage: m }) => ({ ...m, amount: Amount.from(m.amount) }))
    .sort((a, b) => a.amount.compareTo(b.amount))
    .map(({ amount, id, B_ }) =>
      record(0x21, concatBytes(amountAndKeyset(amount, id), record(3, sha256(hexToBytes(B_))))),
    );
  const digest = sha256(concatBytes(...records, ...outputs));
  for (const [index, proof] of inputs.entries()) {
    if (!isBlsKeyset(proof.id)) continue;
    const signatures = getP2PKWitnessSignatures(proof.witness);
    const inputDigest = taggedHash('Cashu_TransactionInput', digest, sha256(records[index]!));
    if (
      signatures.length !== 1 ||
      JSON.stringify({ signatures }) !== proof.witness ||
      !schnorrVerifyDigest(signatures[0]!, inputDigest, proof.secret)
    )
      throw new ProofValidationError('Invalid persisted Send Swap witness');
  }
  return inputs;
}
