import {
  isBlsKeyset,
  normalizeProofAmounts,
  verifyReceivedProofs,
  Mint,
  type Proof,
  type Token,
} from '@cashu/cashu-ts';
import { createStrictWallet } from '@core/infra/StrictWallet.ts';
import type { P2pkSigner } from '@core/keypairs/P2pkSigner.ts';
import { ProofValidationError } from '@core/models/Error.ts';
import type { Keyset } from '@core/models/Keyset.ts';
import { createKeyChain } from './KeysetSelection.ts';
import { getReceiveSigningKeys } from './P2pkReceiveValidation.ts';

/** Verify a resolved token and prepare legacy witnesses before committing any outputs. */
export async function prepareProofsForReceiving(
  token: Token,
  keysets: Keyset[],
  signer: P2pkSigner,
): Promise<Proof[]> {
  let proofs: Proof[];
  try {
    // Snapshot caller-owned spending data before the SDK yields during batched verification.
    proofs = normalizeProofAmounts(token.proofs).map(
      ({ id, amount, secret, C, dleq, spend_info }) => {
        const input = { id, amount, secret, C };
        if (!secret || !C || !id) throw new ProofValidationError('Invalid Receive input');
        if (!isBlsKeyset(id)) return { ...input, ...(dleq != null && { dleq: { ...dleq } }) };
        if (!spend_info) throw new ProofValidationError('Missing v3 spending information');
        const { k, K, E, u, tree } = spend_info;
        if (tree !== undefined && !Array.isArray(tree))
          throw new ProofValidationError('Invalid v3 tree');
        return { ...input, spend_info: { k, K, E, u, tree: tree?.slice() } };
      },
    );
    if (new Set(proofs.map(({ secret }) => secret)).size !== proofs.length)
      throw new ProofValidationError('Duplicate Receive input secret');
    const keyChain = createKeyChain(token.mint, token.unit!, keysets);
    const { invalid } = await verifyReceivedProofs(proofs, (id) => {
      const keys = keyChain.getKeyset(id).toMintKeys();
      if (!keys) throw new ProofValidationError('Receive input keyset has no keys');
      return keys;
    });
    if (invalid.length) {
      const first = invalid[0]!;
      if (!isBlsKeyset(first.proof.id)) throw new ProofValidationError(first.error.message);
      throw new ProofValidationError('Invalid v3 proof or spending information');
    }
    const bls = proofs.filter(({ id }) => isBlsKeyset(id));
    if (bls.length) {
      // Without a mint leaf allowlist, count even unadvertised competing paths.
      const wallet = createStrictWallet(new Mint(token.mint), { unit: token.unit });
      for (const option of wallet.spendOptions(bls)) {
        if (
          !option.keyPath ||
          option.keyPathHeldBy !== 'bearer' ||
          option.othersCanSpendAt !== undefined ||
          option.script.some(({ leaf }) => leaf.type !== 'commit')
        )
          throw new ProofValidationError('Unsupported v3 Receive spending condition');
      }
    }
  } catch (error) {
    if (error instanceof ProofValidationError) throw error;
    // SDK parse failures can contain caller-supplied values, including private material.
    throw new ProofValidationError('Invalid Receive input proofs');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const prepared: Proof[] = [];
  for (const { dleq: _, ...proof } of proofs) {
    if (isBlsKeyset(proof.id)) {
      // A v3 witness authorizes a particular transaction. Never import one from a token.
      prepared.push(proof);
      continue;
    }
    const signingKeys = getReceiveSigningKeys(proof.secret, nowSeconds);
    prepared.push(
      signingKeys.length
        ? await signer.signProof(proof, signingKeys[0]!, signingKeys.slice(1))
        : { ...proof, witness: undefined },
    );
  }
  return prepared;
}
