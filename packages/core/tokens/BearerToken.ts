import { isBlsKeyset, type Proof } from '@cashu/cashu-ts';
import { assertBearerAuthority } from '@core/proofs/SpendInfo.ts';

/** Only the outgoing proof's own bearer key travels. Never copy a v3 witness or Wallet metadata. */
export function bearerTokenProof(proof: Proof): Proof {
  const { id, amount, secret, C } = proof;
  if (!isBlsKeyset(id)) return proof;
  assertBearerAuthority(proof);
  const { k, K } = proof.spend_info!;
  return { id, amount, secret, C, spend_info: K ? { k, K } : { k } };
}
