import { KeyChain, type KeyChainCache } from '@cashu/cashu-ts';
import { DEFAULT_UNIT, normalizeUnit } from '@core/amounts.ts';
import { OutputKeysetInactiveError, ProofValidationError } from '@core/models/Error.ts';
import type { Keyset } from '@core/models/Keyset.ts';
import type { SerializedOutputData } from '@core/utils.ts';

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

/** Return confirmed retirements. Missing, omitted or incompatible keys cannot authorize
 * new outputs, but are not evidence that a saved plan can be replaced. */
export function checkOutputKeysets(
  mintUrl: string,
  keysets: readonly Keyset[],
  unit: string,
  keysetIds: readonly string[],
): string[] {
  if (keysetIds.length === 0) return [];
  const inactive: string[] = [];
  for (const id of keysetIds) {
    const keyset = keysets.find((entry) => entry.id === id);
    if (!keyset || keyset.unlisted)
      throw new ProofValidationError(`Output keyset ${id} is unavailable`);
    if (!keyset.active) inactive.push(id);
  }
  if (inactive.length) return inactive;
  const keyChain = createKeyChain(mintUrl, normalizeKeysetUnit(unit), keysets);
  for (const id of keysetIds) {
    const keyset = keyChain.getKeyset(id);
    if (!keyset.hasHexId || !keyset.isActive) {
      throw new ProofValidationError(`Keyset ${id} cannot issue new outputs`);
    }
  }
  return [];
}

/**
 * Validate a prepared Send, Receive or Melt's saved output keysets before authorization.
 * Confirmed-inactive keysets raise `OutputKeysetInactiveError`; missing or incompatible keysets
 * raise `ProofValidationError`.
 */
export function assertSubmittableOutputKeysets(
  operationType: 'send' | 'receive' | 'melt',
  operationId: string,
  mintUrl: string,
  keysets: readonly Keyset[],
  unit: string,
  ...plans: readonly (SerializedOutputData | undefined)[]
): void {
  const keysetIds = getOutputKeysetIds(...plans);
  const inactiveKeysetIds = checkOutputKeysets(mintUrl, keysets, unit, keysetIds);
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
export function toCachedKeyset(keyset: Keyset): KeyChainCache['keysets'][number] {
  return {
    id: keyset.id,
    unit: normalizeKeysetUnit(keyset.unit),
    active: keyset.active,
    input_fee_ppk: keyset.feePpk,
    final_expiry: keyset.finalExpiry,
    keys: keyset.keypairs,
  };
}

/** The same fee and selection model is used during preflight and authoritative reservation. */
export function createKeyChain(
  mintUrl: string,
  unit: string,
  keysets: readonly Keyset[],
): KeyChain {
  return KeyChain.fromCache(mintUrl, unit, {
    mintUrl,
    keysets: keysets.map(toCachedKeyset),
  } satisfies KeyChainCache);
}
