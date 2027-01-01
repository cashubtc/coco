import { normalizeUnit } from '../../amounts.ts';
import { ProofValidationError } from '../../models/Error.ts';
import { sameSpendInfo } from '../../proofs/SpendInfo.ts';
import type { CoreTransaction } from '../../transactions/CoreTransaction.ts';
import { defineTransition } from '../../transactions/Transition.ts';
import type { CoreProof } from '../../types.ts';
import { getProofStateInputsFromSerializedOutputs, normalizeMintUrl } from '../../utils.ts';

/**
 * An executing Send still counts its reserved inputs. Only Send can settle them together with
 * change and the outgoing token. After settlement only the token remains unavailable.
 */
async function findSendOwnedSecrets(tx: CoreTransaction, mintUrl: string, proofs: CoreProof[]) {
  const owned = new Set<string>();
  if (!proofs.length) return owned;
  const sends = await tx.sendOperations.getPending();
  if (!sends.length) return owned;
  const scanned = new Map(proofs.map((proof) => [proof.secret, proof]));
  for (const send of sends) {
    if (send.mintUrl !== mintUrl || send.state === 'init') continue;
    if (!send.needsSwap) {
      for (const secret of send.inputProofSecrets) owned.add(secret);
      continue;
    }
    if (!send.outputData) continue;
    const { keep, send: outgoing } = send.outputData;
    const outputs = send.state === 'executing' ? [...keep, ...outgoing] : outgoing;
    const identities = getProofStateInputsFromSerializedOutputs(outputs);
    for (const [index, { secret, id }] of identities.entries()) {
      const proof = scanned.get(secret);
      if (!proof) continue;
      const output = outputs[index]!;
      if (
        proof.id !== id ||
        proof.unit !== normalizeUnit(send.unit) ||
        !proof.amount.equals(output.blindedMessage.amount) ||
        !sameSpendInfo(proof.spend_info, output.spendInfo)
      ) {
        throw new ProofValidationError('Restored proof conflicts with the Send output plan');
      }
      owned.add(secret);
    }
  }
  return owned;
}

/** Import an already-issued keyset result and its high-water mark in one caller-owned scope. */
export const applyRestoreResult = defineTransition(
  async (
    tx,
    input: {
      mintUrl: string;
      keysetId: string;
      proofs: CoreProof[];
      nextCounter: number;
    },
  ) => {
    const mintUrl = normalizeMintUrl(input.mintUrl);
    if (input.proofs.some((proof) => proof.id !== input.keysetId)) {
      throw new ProofValidationError('Restored proof belongs to a different keyset');
    }
    const owned = await findSendOwnedSecrets(tx, mintUrl, input.proofs);
    const changes = await tx.proofs.importRestored(mintUrl, input.proofs, owned);
    const counter = await tx.outputs.advanceCounterToAtLeast(
      mintUrl,
      input.keysetId,
      input.nextCounter,
    );
    return { ...changes, counter };
  },
);
