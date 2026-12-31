import {
  isBlsKeyset,
  Mint,
  normalizeProofAmounts,
  verifyReceivedProofs,
  type Proof,
  type SpendOptions,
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
    proofs = normalizeProofAmounts(token.proofs).map(snapshotReceiveInput);
    assertDistinctSecrets(proofs);
    await assertValidProofs(proofs, token, keysets);
    assertSupportedV3SpendingConditions(proofs, token);
  } catch (error) {
    if (error instanceof ProofValidationError) throw error;
    // SDK parse failures can contain caller-supplied values, including private material.
    throw new ProofValidationError('Invalid Receive input proofs');
  }

  return prepareLegacyWitnesses(proofs, signer);
}

/**
 * Copy only verification and spending data before SDK verification yields.
 * A v3 witness authorizes a particular transaction, so never import one from a token.
 */
function snapshotReceiveInput({ id, amount, secret, C, dleq, spend_info }: Proof): Proof {
  if (!secret || !C || !id) throw new ProofValidationError('Invalid Receive input');
  const input = { id, amount, secret, C };
  if (!isBlsKeyset(id)) return dleq == null ? input : { ...input, dleq: { ...dleq } };

  if (!spend_info) throw new ProofValidationError('Missing v3 spending information');
  const { k, K, E, u, tree } = spend_info;
  if (tree !== undefined && !Array.isArray(tree)) throw new ProofValidationError('Invalid v3 tree');
  return { ...input, spend_info: { k, K, E, u, tree: tree?.slice() } };
}

function assertDistinctSecrets(proofs: Proof[]): void {
  const secrets = new Set(proofs.map(({ secret }) => secret));
  if (secrets.size !== proofs.length)
    throw new ProofValidationError('Duplicate Receive input secret');
}

async function assertValidProofs(proofs: Proof[], token: Token, keysets: Keyset[]): Promise<void> {
  const keyChain = createKeyChain(token.mint, token.unit!, keysets);
  const { invalid } = await verifyReceivedProofs(proofs, (id) => {
    const keys = keyChain.getKeyset(id).toMintKeys();
    if (!keys) throw new ProofValidationError('Receive input keyset has no keys');
    return keys;
  });
  const first = invalid[0];
  if (!first) return;
  if (isBlsKeyset(first.proof.id)) {
    throw new ProofValidationError('Invalid v3 proof or spending information');
  }
  throw new ProofValidationError(first.error.message);
}

function assertSupportedV3SpendingConditions(proofs: Proof[], token: Token): void {
  const v3Proofs = proofs.filter(({ id }) => isBlsKeyset(id));
  if (!v3Proofs.length) return;

  // Without a mint leaf allowlist, count even unadvertised competing paths.
  const wallet = createStrictWallet(new Mint(token.mint), { unit: token.unit });
  if (!wallet.spendOptions(v3Proofs).every(isSupportedBearerSpend)) {
    throw new ProofValidationError('Unsupported v3 Receive spending condition');
  }
}

function isSupportedBearerSpend(options: SpendOptions): boolean {
  return (
    options.keyPath &&
    options.keyPathHeldBy === 'bearer' &&
    options.othersCanSpendAt === undefined &&
    options.script.every(({ leaf }) => leaf.type === 'commit')
  );
}

async function prepareLegacyWitnesses(proofs: Proof[], signer: P2pkSigner): Promise<Proof[]> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const prepared: Proof[] = [];
  for (const { dleq: _, ...proof } of proofs) {
    if (isBlsKeyset(proof.id)) {
      prepared.push(proof);
      continue;
    }
    const [key, ...alternatives] = getReceiveSigningKeys(proof.secret, nowSeconds);
    prepared.push(
      key === undefined
        ? { ...proof, witness: undefined }
        : await signer.signProof(proof, key, alternatives),
    );
  }
  return prepared;
}
