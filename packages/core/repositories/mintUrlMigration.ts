import { normalizeUnit, DEFAULT_UNIT } from '../amounts.ts';
import {
  KeysetKeysConflictError,
  MintUrlMigrationConflictError,
  type MintUrlMigrationConflict,
} from '../models/Error.ts';
import { reconcileKeysetKeypairs, type KeysetKeypairs } from '../models/Keyset.ts';
import { normalizeMintUrl } from '../utils.ts';

export type ReconcileResult<T> =
  | { ok: true; merged: T }
  | { ok: false; conflict: MintUrlMigrationConflict };

export interface MigratableMintRow {
  mintUrl: string;
  name: string;
  mintInfo: string;
  trusted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MigratableKeysetRow {
  mintUrl: string;
  id: string;
  unit: string | null;
  keypairs: string;
  active: number;
  feePpk: number;
  finalExpiry: number | null;
  updatedAt: number;
}

export interface MigratableCounterRow {
  mintUrl: string;
  keysetId: string;
  counter: number;
}

export interface MigratableAuthSessionRow {
  mintUrl: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string | null;
  batPoolJson: string | null;
}

export interface MigratableProofRow {
  mintUrl: string;
  id: string;
  unit: string | null;
  amount: string | number;
  secret: string;
  C: string;
  dleqJson: string | null;
  witnessJson: string | null;
  state: 'inflight' | 'pending' | 'ready' | 'spent';
  createdAt: number;
  usedByOperationId: string | null;
  createdByOperationId: string | null;
}

export interface MigratableLegacyMintQuoteRow {
  mintUrl: string;
  quote: string;
  state: 'UNPAID' | 'PAID' | 'ISSUED';
  request: string;
  amount: string | number;
  unit: string;
  expiry: number | null;
  pubkey: string | null;
}

export interface MigratableCanonicalMintQuoteRow {
  mintUrl: string;
  method: string;
  quoteId: string;
  state: 'UNPAID' | 'PAID' | 'ISSUED' | null;
  request: string;
  amount: string | number | null;
  unit: string;
  expiry: number | null;
  pubkey: string | null;
  quoteDataJson: string | null;
  amountPaid: string | number;
  amountIssued: string | number;
  remoteUpdatedAt: number | null;
  lastObservedRemoteState: string | null;
  lastObservedRemoteStateAt: number | null;
  reusable: number;
  createdAt: number;
  updatedAt: number;
}

export interface MigratableMeltQuoteRow {
  mintUrl: string;
  method: string;
  quoteId: string;
  state: 'UNPAID' | 'PENDING' | 'PAID';
  request: string;
  amount: string | number;
  unit: string;
  expiry: number;
  fee_reserve: string | number | null;
  payment_preimage: string | null;
  fee_options_json: string | null;
  outpoint: string | null;
  changeJson: string | null;
  lastObservedRemoteState: string | null;
  lastObservedRemoteStateAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface MigratableSendHistoryRow {
  id: number;
  mintUrl: string;
  type: string;
  unit: string;
  amount: string | number;
  createdAt: number;
  quoteId: string | null;
  state: string | null;
  paymentRequest: string | null;
  tokenJson: string | null;
  metadata: string | null;
  operationId: string | null;
}

export type NormalizeJsonResult<T> =
  | { ok: true; changed: boolean; value: T }
  | { ok: false; conflict: MintUrlMigrationConflict };

const MINT_QUOTE_STATE_RANK: Record<string, number> = {
  UNPAID: 0,
  PAID: 1,
  ISSUED: 2,
};

function mintQuoteStateRank(state: string | null | undefined): number {
  if (!state) return -1;
  return MINT_QUOTE_STATE_RANK[state] ?? -1;
}

function uniqueSortedUrls(urls: readonly string[]): string[] {
  return Array.from(new Set(urls)).sort();
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.fromEntries(entries.map(([key, child]) => [key, canonicalizeJsonValue(child)]));
  }
  return value;
}

function canonicalizeJsonString(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  try {
    return JSON.stringify(canonicalizeJsonValue(JSON.parse(raw)));
  } catch {
    return raw;
  }
}

function normalizeStoredUnit(unit: string | null | undefined): string {
  return normalizeUnit(unit ?? undefined, { defaultUnit: DEFAULT_UNIT });
}

function parseBigIntAmount(value: string | number | null | undefined): bigint | null {
  if (value == null) return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function pickFresherRow<T extends { mintUrl: string; updatedAt: number }>(
  rows: readonly T[],
  canonicalMintUrl: string,
): T {
  let winner = rows[0]!;
  for (let i = 1; i < rows.length; i++) {
    const candidate = rows[i]!;
    if (candidate.updatedAt > winner.updatedAt) {
      winner = candidate;
      continue;
    }
    if (candidate.updatedAt === winner.updatedAt) {
      const candidateIsCanonical = candidate.mintUrl === canonicalMintUrl;
      const winnerIsCanonical = winner.mintUrl === canonicalMintUrl;
      if (candidateIsCanonical && !winnerIsCanonical) {
        winner = candidate;
      } else if (candidateIsCanonical === winnerIsCanonical && candidate.mintUrl < winner.mintUrl) {
        winner = candidate;
      }
    }
  }
  return winner;
}

function mergeOptionalIdenticalString(
  values: ReadonlyArray<string | null | undefined>,
  canonicalizeJson = false,
): { ok: true; value: string | null } | { ok: false } {
  let selected: string | null = null;
  let selectedKey: string | null = null;

  for (const raw of values) {
    if (raw == null) continue;
    const key = canonicalizeJson ? canonicalizeJsonString(raw) : raw;
    if (selected === null) {
      selected = raw;
      selectedKey = key;
    } else if (selectedKey !== key) {
      return { ok: false };
    }
  }

  return { ok: true, value: selected };
}

/**
 * Safely normalize a persisted mint URL, returning a structured conflict instead
 * of throwing when the stored value is not a valid URL.
 */
export function tryNormalizePersistedMintUrl(
  table: string,
  key: string,
  mintUrl: string,
): { ok: true; canonicalMintUrl: string } | { ok: false; conflict: MintUrlMigrationConflict } {
  try {
    return { ok: true, canonicalMintUrl: normalizeMintUrl(mintUrl) };
  } catch {
    return {
      ok: false,
      conflict: {
        table,
        canonicalMintUrl: mintUrl,
        sourceMintUrls: [mintUrl],
        key,
        reason: 'Persisted mint URL is not a valid URL',
      },
    };
  }
}

/**
 * Reconcile colliding `coco_cashu_mints` rows that normalize to the same canonical URL.
 * Always auto-reconcilable: if any conflicting record is untrusted, the merged mint is
 * untrusted; metadata comes from the freshest record and `updatedAt` resets to `0` on
 * collision so the next session refreshes metadata cleanly from the canonical URL.
 */
export function reconcileMintRows(
  canonicalMintUrl: string,
  rows: readonly MigratableMintRow[],
): MigratableMintRow {
  const freshest = pickFresherRow(rows, canonicalMintUrl);
  const trusted = rows.every((row) => Boolean(row.trusted));
  const createdAt = Math.min(...rows.map((row) => row.createdAt));

  return {
    mintUrl: canonicalMintUrl,
    name: freshest.name,
    mintInfo: freshest.mintInfo,
    trusted,
    createdAt,
    updatedAt: rows.length > 1 ? 0 : freshest.updatedAt,
  };
}

/**
 * Reconcile colliding `coco_cashu_keysets` rows on `(mintUrl, id)`.
 * Uses NUT-02 `reconcileKeysetKeypairs`: compatible keys auto-merge with freshest metadata,
 * while differing keys or conflicting units fail closed for manual resolution.
 */
export function reconcileKeysetRows(
  canonicalMintUrl: string,
  rows: readonly MigratableKeysetRow[],
): ReconcileResult<MigratableKeysetRow> {
  const keysetId = rows[0]!.id;
  const sourceMintUrls = uniqueSortedUrls(rows.map((row) => row.mintUrl));

  let mergedKeypairs: KeysetKeypairs | null = null;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.keypairs);
    } catch {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_keysets',
          canonicalMintUrl,
          sourceMintUrls,
          key: keysetId,
          reason: 'Malformed keyset keypairs JSON',
        },
      };
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_keysets',
          canonicalMintUrl,
          sourceMintUrls,
          key: keysetId,
          reason: 'Invalid keyset keypairs JSON shape',
        },
      };
    }

    try {
      mergedKeypairs = reconcileKeysetKeypairs(
        canonicalMintUrl,
        keysetId,
        mergedKeypairs,
        parsed as KeysetKeypairs,
      );
    } catch (error) {
      if (error instanceof KeysetKeysConflictError) {
        return {
          ok: false,
          conflict: {
            table: 'coco_cashu_keysets',
            canonicalMintUrl,
            sourceMintUrls,
            key: keysetId,
            reason: 'Conflicting keypairs for the same keyset id',
          },
        };
      }
      throw error;
    }
  }

  let mergedUnit: string | null = null;
  for (const row of rows) {
    const trimmed = row.unit?.trim();
    if (!trimmed) continue;
    const normalized = trimmed.toLowerCase();
    if (mergedUnit === null) {
      mergedUnit = normalized;
    } else if (mergedUnit !== normalized) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_keysets',
          canonicalMintUrl,
          sourceMintUrls,
          key: keysetId,
          reason: `Conflicting keyset units (${mergedUnit} vs ${normalized})`,
        },
      };
    }
  }

  const freshest = pickFresherRow(rows, canonicalMintUrl);
  const finalExpiry =
    freshest.finalExpiry ?? rows.find((row) => row.finalExpiry != null)?.finalExpiry ?? null;

  return {
    ok: true,
    merged: {
      mintUrl: canonicalMintUrl,
      id: keysetId,
      unit: mergedUnit,
      keypairs: JSON.stringify(mergedKeypairs ?? {}),
      active: freshest.active,
      feePpk: freshest.feePpk,
      finalExpiry,
      updatedAt: freshest.updatedAt,
    },
  };
}

/**
 * Reconcile colliding `coco_cashu_counters` rows on `(mintUrl, keysetId)`.
 * Per ADR-0019, Output Counters never lower, so MAX(counter) is always safe.
 */
export function reconcileCounterRows(
  canonicalMintUrl: string,
  rows: readonly MigratableCounterRow[],
): MigratableCounterRow {
  return {
    mintUrl: canonicalMintUrl,
    keysetId: rows[0]!.keysetId,
    counter: Math.max(...rows.map((row) => row.counter)),
  };
}

/**
 * Reconcile colliding `coco_cashu_auth_sessions` rows on `(mintUrl)`.
 * Keeps the session with the latest expiry and unions any valid BAT pools by secret.
 */
export function reconcileAuthSessionRows(
  canonicalMintUrl: string,
  rows: readonly MigratableAuthSessionRow[],
): ReconcileResult<MigratableAuthSessionRow> {
  const sourceMintUrls = uniqueSortedUrls(rows.map((row) => row.mintUrl));
  let winner = rows[0]!;
  for (let i = 1; i < rows.length; i++) {
    const candidate = rows[i]!;
    if (candidate.expiresAt > winner.expiresAt) {
      winner = candidate;
    } else if (candidate.expiresAt === winner.expiresAt) {
      const candidateIsCanonical = candidate.mintUrl === canonicalMintUrl;
      const winnerIsCanonical = winner.mintUrl === canonicalMintUrl;
      if (
        (candidateIsCanonical && !winnerIsCanonical) ||
        (candidateIsCanonical === winnerIsCanonical && candidate.mintUrl < winner.mintUrl)
      ) {
        winner = candidate;
      }
    }
  }

  let hasAnyBatPool = false;
  const seenSecrets = new Set<string>();
  const mergedBats: unknown[] = [];

  for (const row of rows) {
    if (row.batPoolJson == null) continue;
    hasAnyBatPool = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.batPoolJson);
    } catch {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_auth_sessions',
          canonicalMintUrl,
          sourceMintUrls,
          key: canonicalMintUrl,
          reason: 'Malformed auth session batPoolJson',
        },
      };
    }

    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_auth_sessions',
          canonicalMintUrl,
          sourceMintUrls,
          key: canonicalMintUrl,
          reason: 'Invalid auth session batPoolJson shape',
        },
      };
    }

    for (const item of parsed) {
      const secret =
        item !== null && typeof item === 'object' && 'secret' in item
          ? (item as { secret?: unknown }).secret
          : undefined;
      if (typeof secret === 'string') {
        if (seenSecrets.has(secret)) continue;
        seenSecrets.add(secret);
      }
      mergedBats.push(item);
    }
  }

  return {
    ok: true,
    merged: {
      mintUrl: canonicalMintUrl,
      accessToken: winner.accessToken,
      refreshToken: winner.refreshToken,
      expiresAt: winner.expiresAt,
      scope: winner.scope,
      batPoolJson: hasAnyBatPool ? JSON.stringify(mergedBats) : null,
    },
  };
}

/**
 * Reconcile colliding `coco_cashu_proofs` rows sharing `(mintUrl, secret)`.
 * Never exposes the raw proof secret in conflict diagnostics.
 */
export function reconcileProofRows(
  canonicalMintUrl: string,
  rows: readonly MigratableProofRow[],
): ReconcileResult<MigratableProofRow> {
  const first = rows[0]!;
  const sourceMintUrls = uniqueSortedUrls(rows.map((row) => row.mintUrl));
  const safeKey = `keyset:${first.id}:amount:${String(first.amount)}`;
  const expectedUnit = normalizeStoredUnit(first.unit);
  const expectedAmount = String(first.amount);

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (
      row.id !== first.id ||
      String(row.amount) !== expectedAmount ||
      row.C !== first.C ||
      normalizeStoredUnit(row.unit) !== expectedUnit
    ) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_proofs',
          canonicalMintUrl,
          sourceMintUrls,
          key: safeKey,
          reason: 'Conflicting cryptographic proof fields for the same secret',
        },
      };
    }
  }

  const mergedDleq = mergeOptionalIdenticalString(
    rows.map((row) => row.dleqJson),
    true,
  );
  if (!mergedDleq.ok) {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_proofs',
        canonicalMintUrl,
        sourceMintUrls,
        key: safeKey,
        reason: 'Conflicting proof DLEQ metadata for the same secret',
      },
    };
  }

  const mergedWitness = mergeOptionalIdenticalString(
    rows.map((row) => row.witnessJson),
    true,
  );
  if (!mergedWitness.ok) {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_proofs',
        canonicalMintUrl,
        sourceMintUrls,
        key: safeKey,
        reason: 'Conflicting proof witness metadata for the same secret',
      },
    };
  }

  const firstUsedBy = first.usedByOperationId ?? null;
  const firstCreatedBy = first.createdByOperationId ?? null;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (
      (row.usedByOperationId ?? null) !== firstUsedBy ||
      (row.createdByOperationId ?? null) !== firstCreatedBy
    ) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_proofs',
          canonicalMintUrl,
          sourceMintUrls,
          key: safeKey,
          reason: 'Conflicting proof operation ownership for the same secret',
        },
      };
    }
  }

  const distinctStates = new Set(rows.map((row) => row.state));
  let mergedState: MigratableProofRow['state'];
  if (distinctStates.size === 1) {
    mergedState = first.state;
  } else if (
    firstUsedBy === null &&
    distinctStates.size === 2 &&
    distinctStates.has('ready') &&
    distinctStates.has('spent')
  ) {
    mergedState = 'spent';
  } else {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_proofs',
        canonicalMintUrl,
        sourceMintUrls,
        key: safeKey,
        reason: `Conflicting proof states (${Array.from(distinctStates).sort().join(', ')})`,
      },
    };
  }

  return {
    ok: true,
    merged: {
      mintUrl: canonicalMintUrl,
      id: first.id,
      unit: expectedUnit,
      amount: expectedAmount,
      secret: first.secret,
      C: first.C,
      dleqJson: mergedDleq.value,
      witnessJson: mergedWitness.value,
      state: mergedState,
      createdAt: Math.min(...rows.map((row) => row.createdAt)),
      usedByOperationId: firstUsedBy,
      createdByOperationId: firstCreatedBy,
    },
  };
}

/**
 * Reconcile colliding legacy `coco_cashu_mint_quotes` rows on `(mintUrl, quote)`.
 */
export function reconcileLegacyMintQuoteRows(
  canonicalMintUrl: string,
  rows: readonly MigratableLegacyMintQuoteRow[],
): ReconcileResult<MigratableLegacyMintQuoteRow> {
  const first = rows[0]!;
  const sourceMintUrls = uniqueSortedUrls(rows.map((row) => row.mintUrl));
  const expectedAmount = String(first.amount);
  const expectedUnit = normalizeStoredUnit(first.unit);
  const expectedPubkey = first.pubkey ?? null;

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (
      row.request !== first.request ||
      String(row.amount) !== expectedAmount ||
      normalizeStoredUnit(row.unit) !== expectedUnit ||
      (row.pubkey ?? null) !== expectedPubkey
    ) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_mint_quotes',
          canonicalMintUrl,
          sourceMintUrls,
          key: first.quote,
          reason: 'Conflicting legacy mint quote details for the same quote id',
        },
      };
    }
  }

  let winner = first;
  for (let i = 1; i < rows.length; i++) {
    const candidate = rows[i]!;
    if (mintQuoteStateRank(candidate.state) > mintQuoteStateRank(winner.state)) {
      winner = candidate;
    }
  }

  const expiry = winner.expiry ?? rows.find((row) => row.expiry != null)?.expiry ?? null;

  return {
    ok: true,
    merged: {
      mintUrl: canonicalMintUrl,
      quote: first.quote,
      state: winner.state,
      request: first.request,
      amount: expectedAmount,
      unit: expectedUnit,
      expiry,
      pubkey: expectedPubkey,
    },
  };
}

/**
 * Reconcile colliding `coco_cashu_canonical_mint_quotes` rows on `(mintUrl, quoteId)`.
 */
export function reconcileCanonicalMintQuoteRows(
  canonicalMintUrl: string,
  rows: readonly MigratableCanonicalMintQuoteRow[],
): ReconcileResult<MigratableCanonicalMintQuoteRow> {
  const first = rows[0]!;
  const sourceMintUrls = uniqueSortedUrls(rows.map((row) => row.mintUrl));
  const expectedAmount = first.amount == null ? null : String(first.amount);
  const expectedUnit = normalizeStoredUnit(first.unit);
  const expectedPubkey = first.pubkey ?? null;
  const expectedReusable = Boolean(first.reusable);

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (
      row.method !== first.method ||
      row.request !== first.request ||
      (row.amount == null ? null : String(row.amount)) !== expectedAmount ||
      normalizeStoredUnit(row.unit) !== expectedUnit ||
      (row.pubkey ?? null) !== expectedPubkey ||
      Boolean(row.reusable) !== expectedReusable
    ) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_canonical_mint_quotes',
          canonicalMintUrl,
          sourceMintUrls,
          key: first.quoteId,
          reason: 'Conflicting mint quote identity fields for the same quote id',
        },
      };
    }
  }

  const parsedAccounting = rows.map((row) => ({
    row,
    paid: parseBigIntAmount(row.amountPaid),
    issued: parseBigIntAmount(row.amountIssued),
    stateRank: mintQuoteStateRank(row.state),
  }));

  if (parsedAccounting.some((entry) => entry.paid === null || entry.issued === null)) {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_canonical_mint_quotes',
        canonicalMintUrl,
        sourceMintUrls,
        key: first.quoteId,
        reason: 'Malformed mint quote accounting amount',
      },
    };
  }

  const dominators = parsedAccounting.filter((candidate) =>
    parsedAccounting.every(
      (other) =>
        candidate.paid! >= other.paid! &&
        candidate.issued! >= other.issued! &&
        (expectedReusable || candidate.stateRank >= other.stateRank),
    ),
  );

  if (dominators.length === 0) {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_canonical_mint_quotes',
        canonicalMintUrl,
        sourceMintUrls,
        key: first.quoteId,
        reason: 'Divergent mint quote accounting or state cannot be ordered',
      },
    };
  }

  const mergedQuoteData = mergeOptionalIdenticalString(
    dominators.map((entry) => entry.row.quoteDataJson ?? '{}'),
    true,
  );
  if (!mergedQuoteData.ok) {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_canonical_mint_quotes',
        canonicalMintUrl,
        sourceMintUrls,
        key: first.quoteId,
        reason: 'Conflicting mint quote method metadata for equally progressed rows',
      },
    };
  }

  let winner = dominators[0]!.row;
  for (let i = 1; i < dominators.length; i++) {
    const candidate = dominators[i]!.row;
    const candidateRemote = candidate.remoteUpdatedAt ?? -1;
    const winnerRemote = winner.remoteUpdatedAt ?? -1;
    if (candidateRemote !== winnerRemote) {
      if (candidateRemote > winnerRemote) winner = candidate;
      continue;
    }
    const candidateObs = candidate.lastObservedRemoteStateAt ?? -1;
    const winnerObs = winner.lastObservedRemoteStateAt ?? -1;
    if (candidateObs !== winnerObs) {
      if (candidateObs > winnerObs) winner = candidate;
      continue;
    }
    if (candidate.updatedAt !== winner.updatedAt) {
      if (candidate.updatedAt > winner.updatedAt) winner = candidate;
      continue;
    }
    const candidateIsCanonical = candidate.mintUrl === canonicalMintUrl;
    const winnerIsCanonical = winner.mintUrl === canonicalMintUrl;
    if (
      (candidateIsCanonical && !winnerIsCanonical) ||
      (candidateIsCanonical === winnerIsCanonical && candidate.mintUrl < winner.mintUrl)
    ) {
      winner = candidate;
    }
  }

  const expiry = winner.expiry ?? rows.find((row) => row.expiry != null)?.expiry ?? null;

  return {
    ok: true,
    merged: {
      mintUrl: canonicalMintUrl,
      method: winner.method,
      quoteId: winner.quoteId,
      state: winner.state,
      request: winner.request,
      amount: expectedAmount,
      unit: expectedUnit,
      expiry,
      pubkey: expectedPubkey,
      quoteDataJson: winner.quoteDataJson ?? '{}',
      amountPaid: String(winner.amountPaid),
      amountIssued: String(winner.amountIssued),
      remoteUpdatedAt: winner.remoteUpdatedAt ?? null,
      lastObservedRemoteState: winner.lastObservedRemoteState ?? null,
      lastObservedRemoteStateAt: winner.lastObservedRemoteStateAt ?? null,
      reusable: winner.reusable,
      createdAt: Math.min(...rows.map((row) => row.createdAt)),
      updatedAt: Math.max(...rows.map((row) => row.updatedAt)),
    },
  };
}

/**
 * Reconcile colliding `coco_cashu_melt_quotes` rows on `(mintUrl, quoteId)`.
 * `PAID` is terminal and dominates `UNPAID`/`PENDING`; mixing `PENDING` and `UNPAID`
 * fails closed because `PENDING` can legitimately revert to `UNPAID`.
 */
export function reconcileMeltQuoteRows(
  canonicalMintUrl: string,
  rows: readonly MigratableMeltQuoteRow[],
): ReconcileResult<MigratableMeltQuoteRow> {
  const first = rows[0]!;
  const sourceMintUrls = uniqueSortedUrls(rows.map((row) => row.mintUrl));
  const expectedAmount = String(first.amount);
  const expectedUnit = normalizeStoredUnit(first.unit);

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (
      row.method !== first.method ||
      row.request !== first.request ||
      String(row.amount) !== expectedAmount ||
      normalizeStoredUnit(row.unit) !== expectedUnit
    ) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_melt_quotes',
          canonicalMintUrl,
          sourceMintUrls,
          key: first.quoteId,
          reason: 'Conflicting melt quote identity fields for the same quote id',
        },
      };
    }
  }

  const mergedFeeReserve = mergeOptionalIdenticalString(
    rows.map((row) => (row.fee_reserve == null ? null : String(row.fee_reserve))),
  );
  const mergedPreimage = mergeOptionalIdenticalString(rows.map((row) => row.payment_preimage));
  const mergedOutpoint = mergeOptionalIdenticalString(rows.map((row) => row.outpoint));
  const mergedFeeOptions = mergeOptionalIdenticalString(
    rows.map((row) => row.fee_options_json),
    true,
  );
  const mergedChange = mergeOptionalIdenticalString(
    rows.map((row) => row.changeJson),
    true,
  );

  if (
    !mergedFeeReserve.ok ||
    !mergedPreimage.ok ||
    !mergedOutpoint.ok ||
    !mergedFeeOptions.ok ||
    !mergedChange.ok
  ) {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_melt_quotes',
        canonicalMintUrl,
        sourceMintUrls,
        key: first.quoteId,
        reason: 'Conflicting melt quote settlement or fee fields for the same quote id',
      },
    };
  }

  const paidRows = rows.filter((row) => row.state === 'PAID');
  const distinctStates = new Set(rows.map((row) => row.state));

  let candidatePool: readonly MigratableMeltQuoteRow[];
  if (paidRows.length > 0) {
    candidatePool = paidRows;
  } else if (distinctStates.size === 1) {
    candidatePool = rows;
  } else {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_melt_quotes',
        canonicalMintUrl,
        sourceMintUrls,
        key: first.quoteId,
        reason: `Conflicting non-terminal melt quote states (${Array.from(distinctStates).sort().join(', ')})`,
      },
    };
  }

  const winner = pickFresherRow(candidatePool, canonicalMintUrl);
  const expiry = winner.expiry || Math.max(...rows.map((row) => row.expiry));

  return {
    ok: true,
    merged: {
      mintUrl: canonicalMintUrl,
      method: winner.method,
      quoteId: winner.quoteId,
      state: winner.state,
      request: winner.request,
      amount: expectedAmount,
      unit: expectedUnit,
      expiry,
      fee_reserve: mergedFeeReserve.value,
      payment_preimage: mergedPreimage.value,
      fee_options_json: mergedFeeOptions.value,
      outpoint: mergedOutpoint.value,
      changeJson: mergedChange.value,
      lastObservedRemoteState: winner.lastObservedRemoteState ?? null,
      lastObservedRemoteStateAt: winner.lastObservedRemoteStateAt ?? null,
      createdAt: Math.min(...rows.map((row) => row.createdAt)),
      updatedAt: Math.max(...rows.map((row) => row.updatedAt)),
    },
  };
}

/**
 * Reconcile colliding send history rows sharing `(mintUrl, operationId)`.
 * Exact duplicates deduplicate cleanly; differing payloads require manual resolution.
 */
export function reconcileSendHistoryRows(
  canonicalMintUrl: string,
  rows: readonly MigratableSendHistoryRow[],
): ReconcileResult<MigratableSendHistoryRow> {
  const sorted = [...rows].sort((left, right) => left.id - right.id);
  const first = sorted[0]!;
  const sourceMintUrls = uniqueSortedUrls(rows.map((row) => row.mintUrl));
  const key = first.operationId ?? String(first.id);

  const normalizedTokens: Array<string | null> = [];
  for (const row of sorted) {
    const tokenRes = normalizeTokenJsonMintUrl('coco_cashu_history', key, row.tokenJson);
    if (!tokenRes.ok) return tokenRes;
    normalizedTokens.push(tokenRes.value);
  }

  const expectedUnit = normalizeStoredUnit(first.unit);
  const expectedAmount = String(first.amount);
  const expectedState = first.state ?? null;
  const expectedQuoteId = first.quoteId ?? null;
  const expectedPaymentRequest = first.paymentRequest ?? null;
  const expectedTokenKey = canonicalizeJsonString(normalizedTokens[0]);
  const expectedMetadataKey = canonicalizeJsonString(first.metadata);

  for (let i = 1; i < sorted.length; i++) {
    const row = sorted[i]!;
    if (
      normalizeStoredUnit(row.unit) !== expectedUnit ||
      String(row.amount) !== expectedAmount ||
      (row.state ?? null) !== expectedState ||
      (row.quoteId ?? null) !== expectedQuoteId ||
      (row.paymentRequest ?? null) !== expectedPaymentRequest ||
      canonicalizeJsonString(normalizedTokens[i]) !== expectedTokenKey ||
      canonicalizeJsonString(row.metadata) !== expectedMetadataKey
    ) {
      return {
        ok: false,
        conflict: {
          table: 'coco_cashu_history',
          canonicalMintUrl,
          sourceMintUrls,
          key,
          reason: 'Conflicting send history entries for the same operation id',
        },
      };
    }
  }

  return {
    ok: true,
    merged: {
      ...first,
      mintUrl: canonicalMintUrl,
      tokenJson: normalizedTokens[0] ?? null,
    },
  };
}

/**
 * Normalize the `mint` field inside a serialized Cashu token JSON column.
 */
export function normalizeTokenJsonMintUrl(
  table: string,
  key: string,
  tokenJson: string | null | undefined,
): NormalizeJsonResult<string | null> {
  if (tokenJson == null) {
    return { ok: true, changed: false, value: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(tokenJson);
  } catch {
    return { ok: true, changed: false, value: tokenJson };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: true, changed: false, value: tokenJson };
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.mint !== 'string') {
    return { ok: true, changed: false, value: tokenJson };
  }

  const normalized = tryNormalizePersistedMintUrl(table, key, record.mint);
  if (!normalized.ok) return normalized;

  if (normalized.canonicalMintUrl === record.mint) {
    return { ok: true, changed: false, value: tokenJson };
  }

  return {
    ok: true,
    changed: true,
    value: JSON.stringify({ ...record, mint: normalized.canonicalMintUrl }),
  };
}

/**
 * Normalize and deduplicate a JSON-serialized array of allowed mint URLs.
 */
export function normalizeMintsJsonArray(
  table: string,
  key: string,
  mintsJson: string,
): NormalizeJsonResult<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(mintsJson);
  } catch {
    return {
      ok: false,
      conflict: {
        table,
        canonicalMintUrl: '',
        sourceMintUrls: [],
        key,
        reason: 'Malformed mintsJson array',
      },
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      conflict: {
        table,
        canonicalMintUrl: '',
        sourceMintUrls: [],
        key,
        reason: 'Invalid mintsJson shape',
      },
    };
  }

  const normalizedMints: string[] = [];
  const seen = new Set<string>();
  let changed = false;

  for (const item of parsed) {
    if (typeof item !== 'string') {
      return {
        ok: false,
        conflict: {
          table,
          canonicalMintUrl: '',
          sourceMintUrls: [],
          key,
          reason: 'Non-string entry in mintsJson array',
        },
      };
    }

    const res = tryNormalizePersistedMintUrl(table, key, item);
    if (!res.ok) return res;

    if (res.canonicalMintUrl !== item) {
      changed = true;
    }

    if (seen.has(res.canonicalMintUrl)) {
      changed = true;
      continue;
    }

    seen.add(res.canonicalMintUrl);
    normalizedMints.push(res.canonicalMintUrl);
  }

  return {
    ok: true,
    changed,
    value: changed ? JSON.stringify(normalizedMints) : mintsJson,
  };
}

/**
 * Normalize embedded mint URLs inside a serialized MintSwapOperation `recordJson`.
 */
export function normalizeMintSwapRecordJson(
  key: string,
  recordJson: string,
): NormalizeJsonResult<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(recordJson);
  } catch {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_mint_swap_operations',
        canonicalMintUrl: '',
        sourceMintUrls: [],
        key,
        reason: 'Malformed mint swap recordJson',
      },
    };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      conflict: {
        table: 'coco_cashu_mint_swap_operations',
        canonicalMintUrl: '',
        sourceMintUrls: [],
        key,
        reason: 'Invalid mint swap recordJson shape',
      },
    };
  }

  const record = { ...(parsed as Record<string, unknown>) };
  let changed = false;

  for (const field of ['sourceMintUrl', 'destinationMintUrl'] as const) {
    if (typeof record[field] === 'string') {
      const res = tryNormalizePersistedMintUrl(
        'coco_cashu_mint_swap_operations',
        key,
        record[field],
      );
      if (!res.ok) return res;
      if (res.canonicalMintUrl !== record[field]) {
        record[field] = res.canonicalMintUrl;
        changed = true;
      }
    }
  }

  for (const quoteField of ['sourceQuote', 'destinationQuote'] as const) {
    const quote = record[quoteField];
    if (
      quote !== null &&
      typeof quote === 'object' &&
      !Array.isArray(quote) &&
      typeof (quote as Record<string, unknown>).mintUrl === 'string'
    ) {
      const quoteRecord = quote as Record<string, unknown>;
      const res = tryNormalizePersistedMintUrl(
        'coco_cashu_mint_swap_operations',
        key,
        quoteRecord.mintUrl as string,
      );
      if (!res.ok) return res;
      if (res.canonicalMintUrl !== quoteRecord.mintUrl) {
        record[quoteField] = { ...quoteRecord, mintUrl: res.canonicalMintUrl };
        changed = true;
      }
    }
  }

  return {
    ok: true,
    changed,
    value: changed ? JSON.stringify(record) : recordJson,
  };
}

/**
 * Throw `MintUrlMigrationConflictError` if any unresolved conflicts were collected.
 */
export function assertNoMintUrlMigrationConflicts(
  conflicts: readonly MintUrlMigrationConflict[],
): void {
  if (conflicts.length > 0) {
    throw new MintUrlMigrationConflictError(conflicts);
  }
}
