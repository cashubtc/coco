import type { Transaction as DexieTransaction } from 'dexie';
import {
  assertNoMintUrlMigrationConflicts,
  normalizeMintsJsonArray,
  normalizeMintSwapRecordJson,
  normalizeTokenJsonMintUrl,
  reconcileAuthSessionRows,
  reconcileCanonicalMintQuoteRows,
  reconcileCounterRows,
  reconcileKeysetRows,
  reconcileLegacyMintQuoteRows,
  reconcileMeltQuoteRows,
  reconcileMintRows,
  reconcileProofRows,
  reconcileSendHistoryRows,
  tryNormalizePersistedMintUrl,
  type MigratableAuthSessionRow,
  type MigratableCanonicalMintQuoteRow,
  type MigratableCounterRow,
  type MigratableKeysetRow,
  type MigratableLegacyMintQuoteRow,
  type MigratableMeltQuoteRow,
  type MigratableMintRow,
  type MigratableProofRow,
  type MigratableSendHistoryRow,
  type MintUrlMigrationConflict,
} from '@cashu/coco-core/adapter';
import type {
  AuthSessionRow,
  BatchMintMemberRow,
  BatchMintOperationRow,
  CounterRow,
  KeysetRow,
  MeltOperationRow,
  MeltQuoteRow,
  MintOperationRow,
  MintQuoteRow,
  MintRow,
  MintSwapOperationRow,
  PaymentRequestReceiveAttemptRow,
  PaymentRequestReceiveOperationRow,
  ProofRow,
  ReceiveOperationRow,
  SendOperationRow,
} from './db.ts';

interface LegacyMintQuoteRow {
  mintUrl: string;
  quote: string;
  state: 'UNPAID' | 'PAID' | 'ISSUED';
  request: string;
  amount: string | number;
  unit: string;
  expiry?: number | null;
  pubkey?: string | null;
}

interface IdbHistoryRow {
  id: number;
  mintUrl: string;
  type: 'mint' | 'melt' | 'send' | 'receive';
  unit: string;
  amount: string | number;
  createdAt: number;
  quoteId?: string | null;
  state?: string | null;
  paymentRequest?: string | null;
  tokenJson?: string | null;
  metadata?: Record<string, string> | string | null;
  operationId?: string | null;
}

interface GroupMutation<TRow, TMerged> {
  sources: TRow[];
  merged: TMerged;
}

function addToGroup<T>(groups: Map<string, T[]>, key: string, item: T): void {
  const list = groups.get(key);
  if (list) {
    list.push(item);
  } else {
    groups.set(key, [item]);
  }
}

function uniqueSortedUrls(urls: readonly string[]): string[] {
  return Array.from(new Set(urls)).sort();
}

/**
 * Dexie v37 upgrade:
 * Phase 1 inspects all mint-URL-bearing stores and plans all merges while collecting every
 * conflict that requires manual intervention.
 * Phase 2 throws `MintUrlMigrationConflictError` before writing if any conflict exists,
 * aborting the IndexedDB versionchange transaction cleanly.
 * Phase 3 applies all rewrites and reconciliations atomically.
 */
export async function canonicalizePersistedMintUrls(tx: DexieTransaction): Promise<void> {
  const conflicts: MintUrlMigrationConflict[] = [];

  // 1. coco_cashu_mints
  const mintRows = (await tx.table('coco_cashu_mints').toArray()) as MintRow[];
  const mintGroups = new Map<string, { sources: MintRow[]; migratable: MigratableMintRow[] }>();
  for (const row of mintRows) {
    const normalized = tryNormalizePersistedMintUrl('coco_cashu_mints', row.mintUrl, row.mintUrl);
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const existing = mintGroups.get(normalized.canonicalMintUrl);
    const migratableRow: MigratableMintRow = {
      mintUrl: row.mintUrl,
      name: row.name,
      mintInfo: row.mintInfo,
      trusted: row.trusted !== false,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
    if (existing) {
      existing.sources.push(row);
      existing.migratable.push(migratableRow);
    } else {
      mintGroups.set(normalized.canonicalMintUrl, {
        sources: [row],
        migratable: [migratableRow],
      });
    }
  }
  const mintMutations: GroupMutation<MintRow, MintRow>[] = [];
  for (const [canonicalMintUrl, group] of mintGroups) {
    if (group.sources.length === 1 && group.sources[0]!.mintUrl === canonicalMintUrl) continue;
    const merged = reconcileMintRows(canonicalMintUrl, group.migratable);
    mintMutations.push({
      sources: group.sources,
      merged: {
        mintUrl: merged.mintUrl,
        name: merged.name,
        mintInfo: merged.mintInfo,
        trusted: merged.trusted,
        createdAt: merged.createdAt,
        updatedAt: merged.updatedAt,
      },
    });
  }

  // 2. coco_cashu_keysets
  const keysetRows = (await tx.table('coco_cashu_keysets').toArray()) as KeysetRow[];
  const keysetGroups = new Map<
    string,
    { canonicalMintUrl: string; sources: KeysetRow[]; migratable: MigratableKeysetRow[] }
  >();
  for (const row of keysetRows) {
    const normalized = tryNormalizePersistedMintUrl('coco_cashu_keysets', row.id, row.mintUrl);
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${normalized.canonicalMintUrl}\0${row.id}`;
    const migratableRow: MigratableKeysetRow = {
      mintUrl: row.mintUrl,
      id: row.id,
      unit: row.unit ?? null,
      keypairs: row.keypairs,
      active: row.active,
      feePpk: row.feePpk,
      finalExpiry: row.finalExpiry ?? null,
      updatedAt: row.updatedAt,
    };
    const existing = keysetGroups.get(groupKey);
    if (existing) {
      existing.sources.push(row);
      existing.migratable.push(migratableRow);
    } else {
      keysetGroups.set(groupKey, {
        canonicalMintUrl: normalized.canonicalMintUrl,
        sources: [row],
        migratable: [migratableRow],
      });
    }
  }
  const keysetMutations: GroupMutation<KeysetRow, KeysetRow>[] = [];
  for (const group of keysetGroups.values()) {
    if (group.sources.length === 1 && group.sources[0]!.mintUrl === group.canonicalMintUrl) {
      continue;
    }
    if (group.sources.length === 1) {
      keysetMutations.push({
        sources: group.sources,
        merged: { ...group.sources[0]!, mintUrl: group.canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileKeysetRows(group.canonicalMintUrl, group.migratable);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    const merged: KeysetRow = {
      mintUrl: reconciled.merged.mintUrl,
      id: reconciled.merged.id,
      keypairs: reconciled.merged.keypairs,
      active: reconciled.merged.active,
      feePpk: reconciled.merged.feePpk,
      updatedAt: reconciled.merged.updatedAt,
      ...(reconciled.merged.unit != null ? { unit: reconciled.merged.unit } : {}),
      ...(reconciled.merged.finalExpiry != null
        ? { finalExpiry: reconciled.merged.finalExpiry }
        : {}),
    };
    keysetMutations.push({ sources: group.sources, merged });
  }

  // 3. coco_cashu_counters
  const counterRows = (await tx.table('coco_cashu_counters').toArray()) as CounterRow[];
  const counterGroups = new Map<string, { canonicalMintUrl: string; rows: CounterRow[] }>();
  for (const row of counterRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_counters',
      row.keysetId,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${normalized.canonicalMintUrl}\0${row.keysetId}`;
    const existing = counterGroups.get(groupKey);
    if (existing) {
      existing.rows.push(row);
    } else {
      counterGroups.set(groupKey, { canonicalMintUrl: normalized.canonicalMintUrl, rows: [row] });
    }
  }
  const counterMutations: GroupMutation<CounterRow, CounterRow>[] = [];
  for (const { canonicalMintUrl, rows } of counterGroups.values()) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    const merged = reconcileCounterRows(canonicalMintUrl, rows as MigratableCounterRow[]);
    counterMutations.push({ sources: rows, merged });
  }

  // 4. coco_cashu_auth_sessions
  const authRows = (await tx.table('coco_cashu_auth_sessions').toArray()) as AuthSessionRow[];
  const authGroups = new Map<string, AuthSessionRow[]>();
  for (const row of authRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_auth_sessions',
      row.mintUrl,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    addToGroup(authGroups, normalized.canonicalMintUrl, row);
  }
  const authMutations: GroupMutation<AuthSessionRow, AuthSessionRow>[] = [];
  for (const [canonicalMintUrl, rows] of authGroups) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    if (rows.length === 1) {
      authMutations.push({ sources: rows, merged: { ...rows[0]!, mintUrl: canonicalMintUrl } });
      continue;
    }
    const reconciled = reconcileAuthSessionRows(
      canonicalMintUrl,
      rows as MigratableAuthSessionRow[],
    );
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    authMutations.push({ sources: rows, merged: reconciled.merged });
  }

  // 5. coco_cashu_proofs (IndexedDB uses `witness` instead of `witnessJson`)
  const proofRows = (await tx.table('coco_cashu_proofs').toArray()) as ProofRow[];
  const proofGroups = new Map<
    string,
    { canonicalMintUrl: string; sources: ProofRow[]; migratable: MigratableProofRow[] }
  >();
  for (const row of proofRows) {
    const safeKey = `keyset:${row.id}:amount:${String(row.amount)}`;
    const normalized = tryNormalizePersistedMintUrl('coco_cashu_proofs', safeKey, row.mintUrl);
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${normalized.canonicalMintUrl}\0${row.secret}`;
    const migratableRow: MigratableProofRow = {
      mintUrl: row.mintUrl,
      id: row.id,
      unit: row.unit ?? null,
      amount: row.amount,
      secret: row.secret,
      C: row.C,
      dleqJson: row.dleqJson ?? null,
      witnessJson: row.witness ?? null,
      state: row.state,
      createdAt: row.createdAt,
      usedByOperationId: row.usedByOperationId ?? null,
      createdByOperationId: row.createdByOperationId ?? null,
    };
    const existing = proofGroups.get(groupKey);
    if (existing) {
      existing.sources.push(row);
      existing.migratable.push(migratableRow);
    } else {
      proofGroups.set(groupKey, {
        canonicalMintUrl: normalized.canonicalMintUrl,
        sources: [row],
        migratable: [migratableRow],
      });
    }
  }
  const proofMutations: GroupMutation<ProofRow, ProofRow>[] = [];
  for (const group of proofGroups.values()) {
    if (group.sources.length === 1 && group.sources[0]!.mintUrl === group.canonicalMintUrl) {
      continue;
    }
    if (group.sources.length === 1) {
      proofMutations.push({
        sources: group.sources,
        merged: { ...group.sources[0]!, mintUrl: group.canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileProofRows(group.canonicalMintUrl, group.migratable);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    proofMutations.push({
      sources: group.sources,
      merged: {
        mintUrl: reconciled.merged.mintUrl,
        id: reconciled.merged.id,
        unit: reconciled.merged.unit,
        amount: reconciled.merged.amount,
        secret: reconciled.merged.secret,
        C: reconciled.merged.C,
        dleqJson: reconciled.merged.dleqJson,
        witness: reconciled.merged.witnessJson,
        state: reconciled.merged.state,
        createdAt: reconciled.merged.createdAt,
        usedByOperationId: reconciled.merged.usedByOperationId,
        createdByOperationId: reconciled.merged.createdByOperationId,
      },
    });
  }

  // 6. coco_cashu_mint_quotes (legacy)
  const legacyMintQuoteRows = (await tx
    .table('coco_cashu_mint_quotes')
    .toArray()) as LegacyMintQuoteRow[];
  const legacyMintQuoteGroups = new Map<
    string,
    {
      canonicalMintUrl: string;
      sources: LegacyMintQuoteRow[];
      migratable: MigratableLegacyMintQuoteRow[];
    }
  >();
  for (const row of legacyMintQuoteRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_mint_quotes',
      row.quote,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${normalized.canonicalMintUrl}\0${row.quote}`;
    const migratableRow: MigratableLegacyMintQuoteRow = {
      mintUrl: row.mintUrl,
      quote: row.quote,
      state: row.state,
      request: row.request,
      amount: row.amount,
      unit: row.unit,
      expiry: row.expiry ?? null,
      pubkey: row.pubkey ?? null,
    };
    const existing = legacyMintQuoteGroups.get(groupKey);
    if (existing) {
      existing.sources.push(row);
      existing.migratable.push(migratableRow);
    } else {
      legacyMintQuoteGroups.set(groupKey, {
        canonicalMintUrl: normalized.canonicalMintUrl,
        sources: [row],
        migratable: [migratableRow],
      });
    }
  }
  const legacyMintQuoteMutations: GroupMutation<LegacyMintQuoteRow, LegacyMintQuoteRow>[] = [];
  for (const group of legacyMintQuoteGroups.values()) {
    if (group.sources.length === 1 && group.sources[0]!.mintUrl === group.canonicalMintUrl) {
      continue;
    }
    if (group.sources.length === 1) {
      legacyMintQuoteMutations.push({
        sources: group.sources,
        merged: { ...group.sources[0]!, mintUrl: group.canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileLegacyMintQuoteRows(group.canonicalMintUrl, group.migratable);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    legacyMintQuoteMutations.push({
      sources: group.sources,
      merged: {
        mintUrl: reconciled.merged.mintUrl,
        quote: reconciled.merged.quote,
        state: reconciled.merged.state,
        request: reconciled.merged.request,
        amount: reconciled.merged.amount,
        unit: reconciled.merged.unit,
        expiry: reconciled.merged.expiry,
        pubkey: reconciled.merged.pubkey,
      },
    });
  }

  // 7. coco_cashu_canonical_mint_quotes (unique on [mintUrl+quoteId])
  const canonicalMintQuoteRows = (await tx
    .table('coco_cashu_canonical_mint_quotes')
    .toArray()) as MintQuoteRow[];
  const canonicalMintQuoteGroups = new Map<
    string,
    {
      canonicalMintUrl: string;
      sources: MintQuoteRow[];
      migratable: MigratableCanonicalMintQuoteRow[];
    }
  >();
  for (const row of canonicalMintQuoteRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_canonical_mint_quotes',
      row.quoteId,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${normalized.canonicalMintUrl}\0${row.quoteId}`;
    const migratableRow: MigratableCanonicalMintQuoteRow = {
      mintUrl: row.mintUrl,
      method: row.method,
      quoteId: row.quoteId,
      state: row.state,
      request: row.request,
      amount: row.amount,
      unit: row.unit,
      expiry: row.expiry,
      pubkey: row.pubkey ?? null,
      quoteDataJson: row.quoteDataJson ?? '{}',
      amountPaid: row.amountPaid,
      amountIssued: row.amountIssued,
      remoteUpdatedAt: row.remoteUpdatedAt ?? null,
      lastObservedRemoteState: row.lastObservedRemoteState ?? null,
      lastObservedRemoteStateAt: row.lastObservedRemoteStateAt ?? null,
      reusable: row.reusable,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
    const existing = canonicalMintQuoteGroups.get(groupKey);
    if (existing) {
      existing.sources.push(row);
      existing.migratable.push(migratableRow);
    } else {
      canonicalMintQuoteGroups.set(groupKey, {
        canonicalMintUrl: normalized.canonicalMintUrl,
        sources: [row],
        migratable: [migratableRow],
      });
    }
  }
  const canonicalMintQuoteMutations: GroupMutation<MintQuoteRow, MintQuoteRow>[] = [];
  for (const group of canonicalMintQuoteGroups.values()) {
    if (group.sources.length === 1 && group.sources[0]!.mintUrl === group.canonicalMintUrl) {
      continue;
    }
    if (group.sources.length === 1) {
      canonicalMintQuoteMutations.push({
        sources: group.sources,
        merged: { ...group.sources[0]!, mintUrl: group.canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileCanonicalMintQuoteRows(group.canonicalMintUrl, group.migratable);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    canonicalMintQuoteMutations.push({
      sources: group.sources,
      merged: {
        mintUrl: reconciled.merged.mintUrl,
        method: reconciled.merged.method,
        quoteId: reconciled.merged.quoteId,
        state: reconciled.merged.state,
        request: reconciled.merged.request,
        amount: reconciled.merged.amount,
        unit: reconciled.merged.unit,
        expiry: reconciled.merged.expiry,
        pubkey: reconciled.merged.pubkey,
        quoteDataJson: reconciled.merged.quoteDataJson,
        amountPaid: reconciled.merged.amountPaid,
        amountIssued: reconciled.merged.amountIssued,
        remoteUpdatedAt: reconciled.merged.remoteUpdatedAt,
        lastObservedRemoteState: reconciled.merged.lastObservedRemoteState as
          | 'UNPAID'
          | 'PAID'
          | 'ISSUED'
          | null,
        lastObservedRemoteStateAt: reconciled.merged.lastObservedRemoteStateAt,
        reusable: reconciled.merged.reusable,
        createdAt: reconciled.merged.createdAt,
        updatedAt: reconciled.merged.updatedAt,
      },
    });
  }

  // 8. coco_cashu_melt_quotes (unique on [mintUrl+quoteId])
  const meltQuoteRows = (await tx.table('coco_cashu_melt_quotes').toArray()) as MeltQuoteRow[];
  const meltQuoteGroups = new Map<
    string,
    { canonicalMintUrl: string; sources: MeltQuoteRow[]; migratable: MigratableMeltQuoteRow[] }
  >();
  for (const row of meltQuoteRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_melt_quotes',
      row.quoteId,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${normalized.canonicalMintUrl}\0${row.quoteId}`;
    const migratableRow: MigratableMeltQuoteRow = {
      mintUrl: row.mintUrl,
      method: row.method,
      quoteId: row.quoteId,
      state: row.state,
      request: row.request,
      amount: row.amount,
      unit: row.unit,
      expiry: row.expiry,
      fee_reserve: row.fee_reserve ?? null,
      payment_preimage: row.payment_preimage ?? null,
      fee_options_json: row.fee_options != null ? JSON.stringify(row.fee_options) : null,
      outpoint: row.outpoint ?? null,
      changeJson: row.change != null ? JSON.stringify(row.change) : null,
      lastObservedRemoteState: row.lastObservedRemoteState ?? null,
      lastObservedRemoteStateAt: row.lastObservedRemoteStateAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
    const existing = meltQuoteGroups.get(groupKey);
    if (existing) {
      existing.sources.push(row);
      existing.migratable.push(migratableRow);
    } else {
      meltQuoteGroups.set(groupKey, {
        canonicalMintUrl: normalized.canonicalMintUrl,
        sources: [row],
        migratable: [migratableRow],
      });
    }
  }
  const meltQuoteMutations: GroupMutation<MeltQuoteRow, MeltQuoteRow>[] = [];
  for (const group of meltQuoteGroups.values()) {
    if (group.sources.length === 1 && group.sources[0]!.mintUrl === group.canonicalMintUrl) {
      continue;
    }
    if (group.sources.length === 1) {
      meltQuoteMutations.push({
        sources: group.sources,
        merged: { ...group.sources[0]!, mintUrl: group.canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileMeltQuoteRows(group.canonicalMintUrl, group.migratable);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    const merged: MeltQuoteRow = {
      mintUrl: reconciled.merged.mintUrl,
      method: reconciled.merged.method,
      quoteId: reconciled.merged.quoteId,
      quote: reconciled.merged.quoteId,
      state: reconciled.merged.state,
      request: reconciled.merged.request,
      amount: reconciled.merged.amount,
      unit: reconciled.merged.unit,
      expiry: reconciled.merged.expiry,
      fee_reserve: reconciled.merged.fee_reserve,
      payment_preimage: reconciled.merged.payment_preimage,
      outpoint: reconciled.merged.outpoint,
      lastObservedRemoteState: reconciled.merged.lastObservedRemoteState as
        | 'UNPAID'
        | 'PENDING'
        | 'PAID'
        | null,
      lastObservedRemoteStateAt: reconciled.merged.lastObservedRemoteStateAt,
      createdAt: reconciled.merged.createdAt,
      updatedAt: reconciled.merged.updatedAt,
      ...(reconciled.merged.fee_options_json != null
        ? { fee_options: JSON.parse(reconciled.merged.fee_options_json) }
        : {}),
      ...(reconciled.merged.changeJson != null
        ? { change: JSON.parse(reconciled.merged.changeJson) }
        : {}),
    };
    meltQuoteMutations.push({ sources: group.sources, merged });
  }

  // 9. coco_cashu_history (send history dedupe on (mintUrl, operationId) + tokenJson.mint)
  const historyRows = (await tx.table('coco_cashu_history').toArray()) as IdbHistoryRow[];
  const sendHistoryGroups = new Map<
    string,
    { canonicalMintUrl: string; sources: IdbHistoryRow[]; migratable: MigratableSendHistoryRow[] }
  >();
  const historyUpdates: IdbHistoryRow[] = [];
  const historyDeleteIds: number[] = [];

  for (const row of historyRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_history',
      String(row.id),
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }

    if (row.type === 'send' && row.operationId != null) {
      const groupKey = `${normalized.canonicalMintUrl}\0${row.operationId}`;
      const serializedMetadata =
        typeof row.metadata === 'string'
          ? row.metadata
          : row.metadata != null
            ? JSON.stringify(row.metadata)
            : null;
      const migratableRow: MigratableSendHistoryRow = {
        id: row.id,
        mintUrl: row.mintUrl,
        type: row.type,
        unit: row.unit,
        amount: row.amount,
        createdAt: row.createdAt,
        quoteId: row.quoteId ?? null,
        state: row.state ?? null,
        paymentRequest: row.paymentRequest ?? null,
        tokenJson: row.tokenJson ?? null,
        metadata: serializedMetadata,
        operationId: row.operationId,
      };
      const existing = sendHistoryGroups.get(groupKey);
      if (existing) {
        existing.sources.push(row);
        existing.migratable.push(migratableRow);
      } else {
        sendHistoryGroups.set(groupKey, {
          canonicalMintUrl: normalized.canonicalMintUrl,
          sources: [row],
          migratable: [migratableRow],
        });
      }
      continue;
    }

    const tokenRes = normalizeTokenJsonMintUrl('coco_cashu_history', String(row.id), row.tokenJson);
    if (!tokenRes.ok) {
      conflicts.push(tokenRes.conflict);
      continue;
    }
    if (normalized.canonicalMintUrl !== row.mintUrl || tokenRes.changed) {
      historyUpdates.push({
        ...row,
        mintUrl: normalized.canonicalMintUrl,
        tokenJson: tokenRes.value,
      });
    }
  }

  for (const group of sendHistoryGroups.values()) {
    if (group.sources.length === 1) {
      const row = group.sources[0]!;
      const tokenRes = normalizeTokenJsonMintUrl(
        'coco_cashu_history',
        row.operationId ?? String(row.id),
        row.tokenJson,
      );
      if (!tokenRes.ok) {
        conflicts.push(tokenRes.conflict);
        continue;
      }
      if (group.canonicalMintUrl !== row.mintUrl || tokenRes.changed) {
        historyUpdates.push({
          ...row,
          mintUrl: group.canonicalMintUrl,
          tokenJson: tokenRes.value,
        });
      }
      continue;
    }

    const reconciled = reconcileSendHistoryRows(group.canonicalMintUrl, group.migratable);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    const keptSource = group.sources.find((row) => row.id === reconciled.merged.id)!;
    for (const row of group.sources) {
      if (row.id !== keptSource.id) {
        historyDeleteIds.push(row.id);
      }
    }
    historyUpdates.push({
      ...keptSource,
      mintUrl: reconciled.merged.mintUrl,
      tokenJson: reconciled.merged.tokenJson,
    });
  }

  // 10. coco_cashu_send_operations (mintUrl + tokenJson.mint)
  const sendOpRows = (await tx.table('coco_cashu_send_operations').toArray()) as SendOperationRow[];
  const sendOpUpdates: SendOperationRow[] = [];
  for (const row of sendOpRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_send_operations',
      row.id,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const tokenRes = normalizeTokenJsonMintUrl('coco_cashu_send_operations', row.id, row.tokenJson);
    if (!tokenRes.ok) {
      conflicts.push(tokenRes.conflict);
      continue;
    }
    if (normalized.canonicalMintUrl !== row.mintUrl || tokenRes.changed) {
      sendOpUpdates.push({
        ...row,
        mintUrl: normalized.canonicalMintUrl,
        tokenJson: tokenRes.value,
      });
    }
  }

  // 11. coco_cashu_melt_operations (uniqueness on [mintUrl+quoteId] when quoteId != null)
  const meltOpRows = (await tx.table('coco_cashu_melt_operations').toArray()) as MeltOperationRow[];
  const meltOpQuoteGroups = new Map<
    string,
    { canonicalMintUrl: string; quoteId: string; rows: MeltOperationRow[] }
  >();
  const meltOpUpdates: MeltOperationRow[] = [];
  for (const row of meltOpRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_melt_operations',
      row.id,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    if (row.quoteId != null) {
      const groupKey = `${normalized.canonicalMintUrl}\0${row.quoteId}`;
      const existing = meltOpQuoteGroups.get(groupKey);
      if (existing) {
        existing.rows.push(row);
      } else {
        meltOpQuoteGroups.set(groupKey, {
          canonicalMintUrl: normalized.canonicalMintUrl,
          quoteId: row.quoteId,
          rows: [row],
        });
      }
    }
    if (normalized.canonicalMintUrl !== row.mintUrl) {
      meltOpUpdates.push({ ...row, mintUrl: normalized.canonicalMintUrl });
    }
  }
  for (const { canonicalMintUrl, quoteId, rows } of meltOpQuoteGroups.values()) {
    if (rows.length > 1) {
      conflicts.push({
        table: 'coco_cashu_melt_operations',
        canonicalMintUrl,
        sourceMintUrls: uniqueSortedUrls(rows.map((row) => row.mintUrl)),
        key: quoteId,
        reason: `Multiple melt operations (${rows.map((r) => r.id).join(', ')}) reference the same quote`,
      });
    }
  }

  // 12. Simple non-unique operation/attempt stores
  const receiveOpRows = (await tx
    .table('coco_cashu_receive_operations')
    .toArray()) as ReceiveOperationRow[];
  const receiveOpUpdates: ReceiveOperationRow[] = [];
  for (const row of receiveOpRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_receive_operations',
      row.id,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    if (normalized.canonicalMintUrl !== row.mintUrl) {
      receiveOpUpdates.push({ ...row, mintUrl: normalized.canonicalMintUrl });
    }
  }

  const mintOpRows = (await tx.table('coco_cashu_mint_operations').toArray()) as MintOperationRow[];
  const mintOpUpdates: MintOperationRow[] = [];
  for (const row of mintOpRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_mint_operations',
      row.id,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    if (normalized.canonicalMintUrl !== row.mintUrl) {
      mintOpUpdates.push({ ...row, mintUrl: normalized.canonicalMintUrl });
    }
  }

  const batchOpRows = (await tx
    .table('coco_cashu_batch_mint_operations')
    .toArray()) as BatchMintOperationRow[];
  const batchOpUpdates: BatchMintOperationRow[] = [];
  for (const row of batchOpRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_batch_mint_operations',
      row.id,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    if (normalized.canonicalMintUrl !== row.mintUrl) {
      batchOpUpdates.push({ ...row, mintUrl: normalized.canonicalMintUrl });
    }
  }

  const prAttemptRows = (await tx
    .table('coco_cashu_payment_request_receive_attempts')
    .toArray()) as PaymentRequestReceiveAttemptRow[];
  const prAttemptUpdates: PaymentRequestReceiveAttemptRow[] = [];
  for (const row of prAttemptRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_payment_request_receive_attempts',
      row.id,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    if (normalized.canonicalMintUrl !== row.mintUrl) {
      prAttemptUpdates.push({ ...row, mintUrl: normalized.canonicalMintUrl });
    }
  }

  // 13. coco_cashu_batch_mint_members (unique index &[operationId+mintUrl+quoteId])
  const batchMemberRows = (await tx
    .table('coco_cashu_batch_mint_members')
    .toArray()) as BatchMintMemberRow[];
  const batchMemberGroups = new Map<
    string,
    { canonicalMintUrl: string; operationId: string; quoteId: string; rows: BatchMintMemberRow[] }
  >();
  const batchMemberUpdates: BatchMintMemberRow[] = [];
  for (const row of batchMemberRows) {
    const normalized = tryNormalizePersistedMintUrl(
      'coco_cashu_batch_mint_members',
      `${row.operationId}:${row.ordinal}`,
      row.mintUrl,
    );
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${row.operationId}\0${normalized.canonicalMintUrl}\0${row.quoteId}`;
    const existing = batchMemberGroups.get(groupKey);
    if (existing) {
      existing.rows.push(row);
    } else {
      batchMemberGroups.set(groupKey, {
        canonicalMintUrl: normalized.canonicalMintUrl,
        operationId: row.operationId,
        quoteId: row.quoteId,
        rows: [row],
      });
    }
    if (normalized.canonicalMintUrl !== row.mintUrl) {
      batchMemberUpdates.push({ ...row, mintUrl: normalized.canonicalMintUrl });
    }
  }
  for (const { canonicalMintUrl, operationId, quoteId, rows } of batchMemberGroups.values()) {
    if (rows.length > 1) {
      conflicts.push({
        table: 'coco_cashu_batch_mint_members',
        canonicalMintUrl,
        sourceMintUrls: uniqueSortedUrls(rows.map((row) => row.mintUrl)),
        key: `${operationId}:${quoteId}`,
        reason: 'Duplicate batch mint members reference the same quote',
      });
    }
  }

  // 14. coco_cashu_mint_swap_operations (two unique quote indexes + recordJson)
  const swapRows = (await tx
    .table('coco_cashu_mint_swap_operations')
    .toArray()) as MintSwapOperationRow[];
  const swapSourceGroups = new Map<
    string,
    { canonicalMintUrl: string; key: string; rows: MintSwapOperationRow[] }
  >();
  const swapDestGroups = new Map<
    string,
    { canonicalMintUrl: string; key: string; rows: MintSwapOperationRow[] }
  >();
  const swapUpdates: MintSwapOperationRow[] = [];

  for (const row of swapRows) {
    const normSource = tryNormalizePersistedMintUrl(
      'coco_cashu_mint_swap_operations',
      `${row.id}:source`,
      row.sourceQuoteMintUrl,
    );
    const normDest = tryNormalizePersistedMintUrl(
      'coco_cashu_mint_swap_operations',
      `${row.id}:destination`,
      row.destinationQuoteMintUrl,
    );
    const recordRes = normalizeMintSwapRecordJson(row.id, row.recordJson);

    if (!normSource.ok) conflicts.push(normSource.conflict);
    if (!normDest.ok) conflicts.push(normDest.conflict);
    if (!recordRes.ok) conflicts.push(recordRes.conflict);
    if (!normSource.ok || !normDest.ok || !recordRes.ok) continue;

    const srcKey = `${normSource.canonicalMintUrl}\0${row.sourceQuoteMethod}\0${row.sourceQuoteId}`;
    const srcExisting = swapSourceGroups.get(srcKey);
    if (srcExisting) {
      srcExisting.rows.push(row);
    } else {
      swapSourceGroups.set(srcKey, {
        canonicalMintUrl: normSource.canonicalMintUrl,
        key: `source:${row.sourceQuoteMethod}:${row.sourceQuoteId}`,
        rows: [row],
      });
    }

    const dstKey = `${normDest.canonicalMintUrl}\0${row.destinationQuoteMethod}\0${row.destinationQuoteId}`;
    const dstExisting = swapDestGroups.get(dstKey);
    if (dstExisting) {
      dstExisting.rows.push(row);
    } else {
      swapDestGroups.set(dstKey, {
        canonicalMintUrl: normDest.canonicalMintUrl,
        key: `destination:${row.destinationQuoteMethod}:${row.destinationQuoteId}`,
        rows: [row],
      });
    }

    if (
      normSource.canonicalMintUrl !== row.sourceQuoteMintUrl ||
      normDest.canonicalMintUrl !== row.destinationQuoteMintUrl ||
      recordRes.changed
    ) {
      swapUpdates.push({
        ...row,
        sourceQuoteMintUrl: normSource.canonicalMintUrl,
        destinationQuoteMintUrl: normDest.canonicalMintUrl,
        recordJson: recordRes.value,
      });
    }
  }

  for (const { canonicalMintUrl, key, rows } of swapSourceGroups.values()) {
    if (rows.length > 1) {
      conflicts.push({
        table: 'coco_cashu_mint_swap_operations',
        canonicalMintUrl,
        sourceMintUrls: uniqueSortedUrls(rows.map((row) => row.sourceQuoteMintUrl)),
        key,
        reason: `Multiple mint swap operations (${rows.map((r) => r.id).join(', ')}) reference the same source quote`,
      });
    }
  }
  for (const { canonicalMintUrl, key, rows } of swapDestGroups.values()) {
    if (rows.length > 1) {
      conflicts.push({
        table: 'coco_cashu_mint_swap_operations',
        canonicalMintUrl,
        sourceMintUrls: uniqueSortedUrls(rows.map((row) => row.destinationQuoteMintUrl)),
        key,
        reason: `Multiple mint swap operations (${rows.map((r) => r.id).join(', ')}) reference the same destination quote`,
      });
    }
  }

  // 15. coco_cashu_payment_request_receive_operations (mintsJson array)
  const prOpRows = (await tx
    .table('coco_cashu_payment_request_receive_operations')
    .toArray()) as PaymentRequestReceiveOperationRow[];
  const prOpUpdates: PaymentRequestReceiveOperationRow[] = [];
  for (const row of prOpRows) {
    const res = normalizeMintsJsonArray(
      'coco_cashu_payment_request_receive_operations',
      row.id,
      row.mintsJson,
    );
    if (!res.ok) {
      conflicts.push(res.conflict);
      continue;
    }
    if (res.changed) {
      prOpUpdates.push({ ...row, mintsJson: res.value });
    }
  }

  // Phase 2: Fail closed before mutating any store.
  assertNoMintUrlMigrationConflicts(conflicts);

  // Phase 3: Apply all updates atomically inside the Dexie versionchange transaction.
  for (const { sources, merged } of mintMutations) {
    for (const source of sources) {
      await tx.table('coco_cashu_mints').delete(source.mintUrl);
    }
    await tx.table('coco_cashu_mints').put(merged);
  }

  for (const { sources, merged } of keysetMutations) {
    for (const source of sources) {
      await tx.table('coco_cashu_keysets').delete([source.mintUrl, source.id]);
    }
    await tx.table('coco_cashu_keysets').put(merged);
  }

  for (const { sources, merged } of counterMutations) {
    for (const source of sources) {
      await tx.table('coco_cashu_counters').delete([source.mintUrl, source.keysetId]);
    }
    await tx.table('coco_cashu_counters').put(merged);
  }

  for (const { sources, merged } of authMutations) {
    for (const source of sources) {
      await tx.table('coco_cashu_auth_sessions').delete(source.mintUrl);
    }
    await tx.table('coco_cashu_auth_sessions').put(merged);
  }

  for (const { sources, merged } of proofMutations) {
    for (const source of sources) {
      await tx.table('coco_cashu_proofs').delete([source.mintUrl, source.secret]);
    }
    await tx.table('coco_cashu_proofs').put(merged);
  }

  for (const { sources, merged } of legacyMintQuoteMutations) {
    for (const source of sources) {
      await tx.table('coco_cashu_mint_quotes').delete([source.mintUrl, source.quote]);
    }
    await tx.table('coco_cashu_mint_quotes').put(merged);
  }

  for (const { sources, merged } of canonicalMintQuoteMutations) {
    for (const source of sources) {
      await tx
        .table('coco_cashu_canonical_mint_quotes')
        .delete([source.mintUrl, source.method, source.quoteId]);
    }
    await tx.table('coco_cashu_canonical_mint_quotes').put(merged);
  }

  for (const { sources, merged } of meltQuoteMutations) {
    for (const source of sources) {
      await tx
        .table('coco_cashu_melt_quotes')
        .delete([source.mintUrl, source.method, source.quoteId]);
    }
    await tx.table('coco_cashu_melt_quotes').put(merged);
  }

  for (const id of historyDeleteIds) {
    await tx.table('coco_cashu_history').delete(id);
  }
  for (const row of historyUpdates) {
    await tx.table('coco_cashu_history').put(row);
  }

  for (const row of sendOpUpdates) {
    await tx.table('coco_cashu_send_operations').put(row);
  }
  for (const row of meltOpUpdates) {
    await tx.table('coco_cashu_melt_operations').put(row);
  }
  for (const row of receiveOpUpdates) {
    await tx.table('coco_cashu_receive_operations').put(row);
  }
  for (const row of mintOpUpdates) {
    await tx.table('coco_cashu_mint_operations').put(row);
  }
  for (const row of batchOpUpdates) {
    await tx.table('coco_cashu_batch_mint_operations').put(row);
  }
  for (const row of batchMemberUpdates) {
    await tx.table('coco_cashu_batch_mint_members').put(row);
  }
  for (const row of swapUpdates) {
    await tx.table('coco_cashu_mint_swap_operations').put(row);
  }
  for (const row of prOpUpdates) {
    await tx.table('coco_cashu_payment_request_receive_operations').put(row);
  }
  for (const row of prAttemptUpdates) {
    await tx.table('coco_cashu_payment_request_receive_attempts').put(row);
  }
}
