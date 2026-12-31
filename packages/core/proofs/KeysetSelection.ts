import { isBlsKeyset, KeyChain, type KeyChainCache, type MintKeys } from '@cashu/cashu-ts';
import { DEFAULT_UNIT, normalizeUnit } from '@core/amounts.ts';
import { OutputKeysetInactiveError, ProofValidationError } from '@core/models/Error.ts';
import type { Keyset } from '@core/models/Keyset.ts';
import { normalizeMintUrl, type SerializedOutputData } from '@core/utils.ts';
import { isKnownKeysetId, isOutputKeysetId, validateKeyset } from './KeysetValidation.ts';

export interface OutputKeysetPolicy {
  /** False for unlocked issuance and legacy NUT-11 Send outputs. */
  allowV3: boolean;
  /** A prepared Mint Swap must keep the keyset of each saved child request. */
  requiredKeysetId?: string;
}

/** V3 issuance requires a NUT-20 lock on every quote in the request. */
export function mintOutputPolicy(
  quotes: readonly { pubkey?: string | null }[],
): OutputKeysetPolicy {
  return { allowV3: quotes.length > 0 && quotes.every((quote) => !!quote.pubkey) };
}

type KeysetSnapshot = Omit<Keyset, 'updatedAt'>;

function matchesOutputPolicy(id: string, policy: OutputKeysetPolicy): boolean {
  return (
    (policy.requiredKeysetId === undefined || id === policy.requiredKeysetId) &&
    (policy.allowV3 || !isBlsKeyset(id))
  );
}

/** Check a canonical mint URL and unit. Only otherwise eligible keys can count as retired. */
export function isEligibleOutputKeyset(
  mintUrl: string,
  unit: string,
  keyset: KeysetSnapshot,
  policy: OutputKeysetPolicy,
): boolean {
  if (
    keyset.mintUrl !== mintUrl ||
    (keyset.unit != null && typeof keyset.unit !== 'string') ||
    typeof keyset.active !== 'boolean' ||
    !isOutputKeysetId(keyset.id) ||
    !matchesOutputPolicy(keyset.id, policy)
  )
    return false;
  // Only legacy stored rows may lack their original unit. Never repair a v3 commitment.
  const keysetUnit = isBlsKeyset(keyset.id) ? keyset.unit : normalizeKeysetUnit(keyset.unit);
  return keysetUnit === unit && validateKeyset({ ...keyset, unit: keysetUnit });
}

/** Rank eligible candidates with cashu-ts (version, fee, then latest expiry). */
export function selectActiveOutputKeyset(
  mintUrl: string,
  unit: string,
  keysets: readonly KeysetSnapshot[],
  policy: OutputKeysetPolicy,
): MintKeys {
  mintUrl = normalizeMintUrl(mintUrl);
  unit = normalizeUnit(unit);
  const eligible = keysets.filter(
    (keyset) => keyset.active && isEligibleOutputKeyset(mintUrl, unit, keyset, policy),
  );
  const keys = eligible.length
    ? createKeyChain(mintUrl, unit, eligible).getCheapestKeyset().toMintKeys()
    : null;
  if (!keys)
    throw new ProofValidationError(
      `No eligible active output keyset at ${mintUrl} for unit ${unit}`,
    );
  return keys;
}

/** The distinct keyset IDs that saved output plans ask the mint to sign on. */
export function getOutputKeysetIds(
  ...plans: readonly (SerializedOutputData | undefined)[]
): string[] {
  const ids = new Set<string>();
  for (const plan of plans) {
    if (!plan) continue;
    for (const output of [...plan.keep, ...plan.send]) ids.add(output.blindedMessage.id);
  }
  return [...ids];
}

/** A v3 Mint output binds the quote signature to its starting issuance position. */
export function hasV3MintOutputs(plan: SerializedOutputData): boolean {
  return getOutputKeysetIds(plan).some((id) => isBlsKeyset(id));
}

/** A saved Mint or Batch Mint plan may need Restore on a historical ID. New signing also requires a hex ID. */
export function assertUniformMintOutputKeysets(
  plan: SerializedOutputData,
  policy: OutputKeysetPolicy,
): void {
  const [id, ...others] = getOutputKeysetIds(plan);
  if (!id || others.length > 0 || !isKnownKeysetId(id) || !matchesOutputPolicy(id, policy))
    throw new ProofValidationError('Mint outputs must use one eligible keyset');
}

/**
 * A verified keyset can be retired explicitly or by omission. Validate the entire plan
 * before returning any retirements so incompatible keys never permit replacement.
 */
export function checkOutputKeysets(
  mintUrl: string,
  keysets: readonly Keyset[],
  unit: string,
  keysetIds: readonly string[],
  policy: OutputKeysetPolicy,
): string[] {
  if (keysetIds.length === 0) return [];
  mintUrl = normalizeMintUrl(mintUrl);
  unit = normalizeUnit(unit);
  const inactive: string[] = [];
  for (const id of keysetIds) {
    const keyset = keysets.find((candidate) => candidate.id === id);
    if (!keyset || !isEligibleOutputKeyset(mintUrl, unit, keyset, policy))
      throw new ProofValidationError(
        `Output keyset ${id} is unavailable or ineligible for unit ${unit}`,
      );
    if (!keyset.active) inactive.push(id);
  }
  return inactive;
}

/**
 * Check the snapshot used to open a Send or Receive remote before authorization.
 * The transition repeats the check against committed metadata.
 */
export function assertSubmittableOutputKeysets(
  operationType: 'send' | 'receive',
  operationId: string,
  mintUrl: string,
  keysets: readonly Keyset[],
  unit: string,
  policy: OutputKeysetPolicy,
  ...plans: readonly (SerializedOutputData | undefined)[]
): void {
  const keysetIds = getOutputKeysetIds(...plans);
  const inactiveKeysetIds = checkOutputKeysets(mintUrl, keysets, unit, keysetIds, policy);
  if (inactiveKeysetIds.length > 0) {
    throw new OutputKeysetInactiveError(operationType, operationId, mintUrl, inactiveKeysetIds);
  }
}

/**
 * The unit a stored keyset is read in: trimmed, lower case, and a blank unit read as the default
 * unit. Storage adapters return an empty unit for a keyset row without one. cashu-ts selects,
 * spends and receives only on keysets whose unit is exactly the wallet unit, so every snapshot
 * Coco hands it uses this reading.
 */
export function normalizeKeysetUnit(unit?: string | null): string {
  return normalizeUnit(unit?.trim() || DEFAULT_UNIT, { defaultUnit: DEFAULT_UNIT });
}

/**
 * The cashu-ts cache entry for a stored keyset. cashu-ts re-derives every cached id and discards
 * the keys of one that does not match; a v2 id commits to `final_expiry`, so omitting it here makes
 * a valid expiring keyset unusable. A v2 id commits to the lower-case unit, so normalizing the unit
 * keeps the id derivable.
 */
export function toCachedKeyset(keyset: KeysetSnapshot): KeyChainCache['keysets'][number] {
  return {
    id: keyset.id,
    unit: normalizeKeysetUnit(keyset.unit),
    active: keyset.active,
    input_fee_ppk: keyset.feePpk,
    final_expiry: keyset.finalExpiry,
    keys: keyset.keypairs,
  };
}

/** Keep historical metadata for input fees, spending and recovery, independent of output policy. */
export function createKeyChain(
  mintUrl: string,
  unit: string,
  keysets: readonly KeysetSnapshot[],
): KeyChain {
  return KeyChain.fromCache(mintUrl, unit, {
    mintUrl,
    keysets: keysets.map(toCachedKeyset),
  } satisfies KeyChainCache);
}
