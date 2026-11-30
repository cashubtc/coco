import { isBlsKeyset, KeyChain, type KeyChainCache, type Wallet } from '@cashu/cashu-ts';
import { DEFAULT_UNIT, normalizeUnit } from '@core/amounts.ts';
import { ProofValidationError } from '@core/models/Error.ts';
import type { Keyset } from '@core/models/Keyset.ts';
import type { SerializedOutputData } from '@core/utils.ts';

export type OutputKeysetStatus = { status: 'active' } | { status: 'inactive'; keysetId: string };

/**
 * Extract the single non-empty output keyset ID from a swap Send output plan.
 */
export function getSendOutputKeysetId(outputs: SerializedOutputData): string {
  const combined = [...outputs.keep, ...outputs.send];
  const keysetId = combined[0]?.blindedMessage.id;
  if (!keysetId || combined.some((output) => output.blindedMessage.id !== keysetId)) {
    throw new ProofValidationError('Send outputs must specify a single non-empty keyset id');
  }
  return keysetId;
}

/**
 * Extract the single non-empty output keyset ID from a Receive output plan.
 */
export function getReceiveOutputKeysetId(outputs: SerializedOutputData): string {
  if (outputs.send.length > 0) {
    throw new ProofValidationError('Invalid persisted Receive request');
  }
  const keysetId = outputs.keep[0]?.blindedMessage.id;
  if (!keysetId || outputs.keep.some((output) => output.blindedMessage.id !== keysetId)) {
    throw new ProofValidationError('Receive outputs must use a single non-empty keyset');
  }
  return keysetId;
}

/**
 * Extract all saved output keyset IDs from a prepared Melt operation, rejecting malformed plans
 * before any keyset activity check.
 */
export function getMeltOutputKeysetIds(operation: {
  needsSwap: boolean;
  changeOutputData: SerializedOutputData;
  swapOutputData?: SerializedOutputData;
}): string[] {
  if (operation.needsSwap !== Boolean(operation.swapOutputData)) {
    throw new ProofValidationError('Melt swap decision does not match its output plan');
  }
  if (operation.changeOutputData.send.length > 0) {
    throw new ProofValidationError('Melt change outputs cannot include send outputs');
  }
  const ids: string[] = [];
  for (const output of operation.changeOutputData.keep) {
    if (!output.blindedMessage.id) throw new ProofValidationError('Missing output keyset ID');
    ids.push(output.blindedMessage.id);
  }
  if (operation.swapOutputData) {
    const sendOutputs = operation.swapOutputData.send;
    const sendKeysetId = sendOutputs[0]?.blindedMessage.id;
    if (!sendKeysetId || sendOutputs.some((output) => output.blindedMessage.id !== sendKeysetId)) {
      throw new ProofValidationError('Melt pre-swap send outputs require one keyset');
    }
    for (const output of [...operation.swapOutputData.keep, ...sendOutputs]) {
      if (!output.blindedMessage.id) throw new ProofValidationError('Missing output keyset ID');
      ids.push(output.blindedMessage.id);
    }
  }
  return ids;
}

/**
 * Validate output keyset IDs against the Wallet Instance that will submit them.
 *
 * Missing metadata, missing or unverified keys, unit mismatches, unsupported versions, empty IDs,
 * and legacy non-hex IDs throw before returning so callers never confuse them with confirmed
 * inactivity. Returns `{ status: 'inactive', keysetId }` only when every referenced output keyset
 * is valid and loaded on the wallet and at least one is positively marked inactive.
 */
export function checkOutputKeysetIds(wallet: Wallet, ids: readonly string[]): OutputKeysetStatus {
  let inactiveKeysetId: string | undefined;
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id) throw new ProofValidationError('Missing output keyset ID');
    if (seen.has(id)) continue;
    seen.add(id);
    const keyset = wallet.getKeyset(id);
    if (!keyset.hasHexId || isBlsKeyset(id)) {
      throw new ProofValidationError(`Keyset ${id} cannot issue new outputs`);
    }
    if (!keyset.isActive && inactiveKeysetId === undefined) {
      inactiveKeysetId = id;
    }
  }
  return inactiveKeysetId
    ? { status: 'inactive', keysetId: inactiveKeysetId }
    : { status: 'active' };
}

/**
 * Validate output keyset IDs against a cached KeyChain snapshot using the same rules as
 * {@link checkOutputKeysetIds}: missing metadata, missing or unverified keys, wrong units,
 * unsupported versions, empty IDs, and legacy non-hex IDs throw instead of reporting inactivity.
 */
export function checkKeyChainOutputKeysetIds(
  keyChain: KeyChain,
  unit: string,
  ids: readonly string[],
): OutputKeysetStatus {
  const normalizedUnit = normalizeKeysetUnit(unit);
  let inactiveKeysetId: string | undefined;
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id) throw new ProofValidationError('Missing output keyset ID');
    if (seen.has(id)) continue;
    seen.add(id);
    const keyset = keyChain.getKeyset(id);
    if (keyset.unit !== normalizedUnit) {
      throw new ProofValidationError(
        `Keyset ${id} unit ${keyset.unit} does not match ${normalizedUnit}`,
      );
    }
    if (!keyset.hasHexId || isBlsKeyset(id) || keyset.version > 2) {
      throw new ProofValidationError(`Keyset ${id} cannot issue new outputs`);
    }
    if (!keyset.hasKeys) {
      throw new ProofValidationError(`Keyset ${id} has no keys loaded`);
    }
    if (!keyset.isActive && inactiveKeysetId === undefined) {
      inactiveKeysetId = id;
    }
  }
  return inactiveKeysetId
    ? { status: 'inactive', keysetId: inactiveKeysetId }
    : { status: 'active' };
}

/**
 * Check new outputs on the Wallet Instance that will use them, before authorizing submission.
 * getKeyset checks the unit, version and loaded keys. Only new outputs require an active hex ID.
 */
export function assertOutputKeyset(wallet: Wallet, id: string): void {
  if (checkOutputKeysetIds(wallet, [id]).status === 'inactive') {
    throw new ProofValidationError(`Keyset ${id} cannot issue new outputs`);
  }
}

export function assertOutputKeysets(wallet: Wallet, outputs: SerializedOutputData): void {
  const ids = [...outputs.keep, ...outputs.send].map((output) => output.blindedMessage.id);
  const status = checkOutputKeysetIds(wallet, ids);
  if (status.status === 'inactive') {
    throw new ProofValidationError(`Keyset ${status.keysetId} cannot issue new outputs`);
  }
}

/**
 * The unit a stored keyset is read in: trimmed, lower case, and a blank unit read as the default
 * unit. Storage adapters return an empty unit for a keyset row without one. cashu-ts selects,
 * spends and receives only on keysets whose unit is exactly the wallet unit, so every snapshot
 * Coco hands it uses this reading.
 */
export function normalizeKeysetUnit(unit?: string | null): string {
  return normalizeUnit(unit || DEFAULT_UNIT, { defaultUnit: DEFAULT_UNIT });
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
