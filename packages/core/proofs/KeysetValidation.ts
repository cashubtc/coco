import {
  Amount,
  Keyset as CashuKeyset,
  isBlsKeyset,
  isValidSecpPubkey,
  pointFromHexG2,
  type MintKeyset,
} from '@cashu/cashu-ts';
import type { Keyset, KeysetKeypairs } from '@core/models/Keyset.ts';

type KeysetMetadata = Pick<Keyset, 'id' | 'unit' | 'feePpk' | 'finalExpiry'>;

/** Only full, supported hex IDs can identify a signing keyset for a new output. */
export function isOutputKeysetId(id: string): boolean {
  return typeof id === 'string' && /^(?:00[0-9a-f]{14}|0[12][0-9a-f]{64})$/.test(id);
}

/** Historical IDs are the first 12 base64 characters of the digest, even if they look hex. */
function isLegacyKeysetId(id: string): boolean {
  return /^[A-Za-z0-9+/]{12}$/.test(id);
}

/** Historical plans can still be verified and restored after their keysets stop signing. */
export function isKnownKeysetId(id: string): boolean {
  return typeof id === 'string' && (isOutputKeysetId(id) || isLegacyKeysetId(id));
}

/** Keep the advertised metadata authoritative even when /keys omits fee or expiry. */
export function fromMintKeyset(
  mintUrl: string,
  metadata: MintKeyset,
  keypairs: KeysetKeypairs,
): Omit<Keyset, 'updatedAt'> {
  return {
    mintUrl,
    id: metadata.id,
    unit: metadata.unit,
    active: metadata.active,
    feePpk: metadata.input_fee_ppk ?? 0,
    finalExpiry: metadata.final_expiry,
    keypairs,
  };
}

/** Keyset metadata carries full IDs. Short v2/v3 IDs are only meaningful in tokens. */
export function validateKeysetMetadata({ id, unit, feePpk, finalExpiry }: KeysetMetadata): boolean {
  if (!isKnownKeysetId(id)) return false;
  return (
    typeof unit === 'string' &&
    /^[a-z0-9_-]+$/.test(isBlsKeyset(id) ? unit : unit.toLowerCase()) &&
    Number.isSafeInteger(feePpk) &&
    feePpk >= 0 &&
    (finalExpiry === undefined || (Number.isSafeInteger(finalExpiry) && finalExpiry >= 0))
  );
}

/**
 * Verify the mint's signing points independently of the ID commitment. A mint can derive a
 * matching ID over unusable points. V2 commits to expiry, whereas v3 keeps it as metadata.
 */
export function validateKeyset(keyset: KeysetMetadata & Pick<Keyset, 'keypairs'>): boolean {
  if (!validateKeysetMetadata(keyset)) return false;
  const { id, unit, keypairs, feePpk, finalExpiry } = keyset;
  if (!keypairs || typeof keypairs !== 'object' || Array.isArray(keypairs)) return false;
  const amounts = Object.keys(keypairs);
  if (amounts.length === 0 || amounts.length > 256) return false;
  const bls = isBlsKeyset(id);
  try {
    for (const amount of amounts) {
      const hex = keypairs[amount];
      if (Amount.from(amount).isZero() || typeof hex !== 'string') return false;
      if (bls) {
        // The decoder also accepts uncompressed points. Only compressed G2 is canonical here.
        if (hex.length !== 192 || !/^[0-9a-f]+$/.test(hex)) return false;
      } else if (!isValidSecpPubkey(hex)) return false;
    }
    // Reject mismatched IDs and case-insensitive duplicates before expensive G2 subgroup checks.
    const verified = CashuKeyset.verifyKeysetId({
      id,
      unit,
      input_fee_ppk: feePpk,
      final_expiry: finalExpiry,
      keys: keypairs,
    });
    if (!verified) return false;
    if (bls) {
      for (const hex of Object.values(keypairs)) pointFromHexG2(hex);
    }
    return true;
  } catch {
    return false;
  }
}
