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
import type { SqlDatabase } from './index.ts';

interface SqlMintRow {
  mintUrl: string;
  name: string;
  mintInfo: string;
  createdAt: number;
  updatedAt: number;
  trusted: number;
}

interface SqlSimpleMintUrlRow {
  id: string;
  mintUrl: string;
}

interface SqlSendOperationRow {
  id: string;
  mintUrl: string;
  tokenJson: string | null;
}

interface SqlMeltOperationRow {
  id: string;
  mintUrl: string;
  quoteId: string | null;
}

interface SqlBatchMintMemberRow {
  operationId: string;
  ordinal: number;
  mintUrl: string;
  quoteId: string;
}

interface SqlMintSwapOperationRow {
  id: string;
  sourceQuoteMintUrl: string;
  sourceQuoteMethod: string;
  sourceQuoteId: string;
  destinationQuoteMintUrl: string;
  destinationQuoteMethod: string;
  destinationQuoteId: string;
  recordJson: string;
}

interface SqlPaymentRequestReceiveOperationRow {
  id: string;
  mintsJson: string;
}

interface GroupMutation<TRow, TMerged> {
  canonicalMintUrl: string;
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
 * Migration `047_canonicalize_mint_urls`:
 * Phase 1 reads all mint-URL-bearing tables and plans all merges while collecting every
 * conflict that requires manual intervention.
 * Phase 2 aborts with `MintUrlMigrationConflictError` before writing if any conflict exists.
 * Phase 3 applies all safe rewrites and reconciliations atomically within the enclosing tx.
 */
export async function canonicalizePersistedMintUrls(db: SqlDatabase): Promise<void> {
  const conflicts: MintUrlMigrationConflict[] = [];

  // 1. coco_cashu_mints
  const mintRows = await db.all<SqlMintRow>(
    'SELECT mintUrl, name, mintInfo, createdAt, updatedAt, trusted FROM coco_cashu_mints',
  );
  const mintGroups = new Map<string, MigratableMintRow[]>();
  for (const row of mintRows) {
    const normalized = tryNormalizePersistedMintUrl('coco_cashu_mints', row.mintUrl, row.mintUrl);
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    addToGroup(mintGroups, normalized.canonicalMintUrl, {
      ...row,
      trusted: row.trusted === 1,
    });
  }
  const mintMutations: GroupMutation<MigratableMintRow, MigratableMintRow>[] = [];
  for (const [canonicalMintUrl, rows] of mintGroups) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    mintMutations.push({
      canonicalMintUrl,
      sources: rows,
      merged: reconcileMintRows(canonicalMintUrl, rows),
    });
  }

  // 2. coco_cashu_keysets
  const keysetRows = await db.all<MigratableKeysetRow>(
    'SELECT mintUrl, id, unit, keypairs, active, feePpk, finalExpiry, updatedAt FROM coco_cashu_keysets',
  );
  const keysetGroups = new Map<string, { canonicalMintUrl: string; rows: MigratableKeysetRow[] }>();
  for (const row of keysetRows) {
    const normalized = tryNormalizePersistedMintUrl('coco_cashu_keysets', row.id, row.mintUrl);
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${normalized.canonicalMintUrl}\0${row.id}`;
    const existing = keysetGroups.get(groupKey);
    if (existing) {
      existing.rows.push(row);
    } else {
      keysetGroups.set(groupKey, { canonicalMintUrl: normalized.canonicalMintUrl, rows: [row] });
    }
  }
  const keysetMutations: GroupMutation<MigratableKeysetRow, MigratableKeysetRow>[] = [];
  for (const { canonicalMintUrl, rows } of keysetGroups.values()) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    if (rows.length === 1) {
      keysetMutations.push({
        canonicalMintUrl,
        sources: rows,
        merged: { ...rows[0]!, mintUrl: canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileKeysetRows(canonicalMintUrl, rows);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    keysetMutations.push({ canonicalMintUrl, sources: rows, merged: reconciled.merged });
  }

  // 3. coco_cashu_counters
  const counterRows = await db.all<MigratableCounterRow>(
    'SELECT mintUrl, keysetId, counter FROM coco_cashu_counters',
  );
  const counterGroups = new Map<
    string,
    { canonicalMintUrl: string; rows: MigratableCounterRow[] }
  >();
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
  const counterMutations: GroupMutation<MigratableCounterRow, MigratableCounterRow>[] = [];
  for (const { canonicalMintUrl, rows } of counterGroups.values()) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    counterMutations.push({
      canonicalMintUrl,
      sources: rows,
      merged: reconcileCounterRows(canonicalMintUrl, rows),
    });
  }

  // 4. coco_cashu_auth_sessions
  const authRows = await db.all<MigratableAuthSessionRow>(
    'SELECT mintUrl, accessToken, refreshToken, expiresAt, scope, batPoolJson FROM coco_cashu_auth_sessions',
  );
  const authGroups = new Map<string, MigratableAuthSessionRow[]>();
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
  const authMutations: GroupMutation<MigratableAuthSessionRow, MigratableAuthSessionRow>[] = [];
  for (const [canonicalMintUrl, rows] of authGroups) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    if (rows.length === 1) {
      authMutations.push({
        canonicalMintUrl,
        sources: rows,
        merged: { ...rows[0]!, mintUrl: canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileAuthSessionRows(canonicalMintUrl, rows);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    authMutations.push({ canonicalMintUrl, sources: rows, merged: reconciled.merged });
  }

  // 5. coco_cashu_proofs
  const proofRows = await db.all<MigratableProofRow>(
    `SELECT mintUrl, id, unit, amount, secret, C, dleqJson, witnessJson, state, createdAt,
            usedByOperationId, createdByOperationId
     FROM coco_cashu_proofs`,
  );
  const proofGroups = new Map<string, { canonicalMintUrl: string; rows: MigratableProofRow[] }>();
  for (const row of proofRows) {
    const safeKey = `keyset:${row.id}:amount:${String(row.amount)}`;
    const normalized = tryNormalizePersistedMintUrl('coco_cashu_proofs', safeKey, row.mintUrl);
    if (!normalized.ok) {
      conflicts.push(normalized.conflict);
      continue;
    }
    const groupKey = `${normalized.canonicalMintUrl}\0${row.secret}`;
    const existing = proofGroups.get(groupKey);
    if (existing) {
      existing.rows.push(row);
    } else {
      proofGroups.set(groupKey, { canonicalMintUrl: normalized.canonicalMintUrl, rows: [row] });
    }
  }
  const proofMutations: GroupMutation<MigratableProofRow, MigratableProofRow>[] = [];
  for (const { canonicalMintUrl, rows } of proofGroups.values()) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    if (rows.length === 1) {
      proofMutations.push({
        canonicalMintUrl,
        sources: rows,
        merged: { ...rows[0]!, mintUrl: canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileProofRows(canonicalMintUrl, rows);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    proofMutations.push({ canonicalMintUrl, sources: rows, merged: reconciled.merged });
  }

  // 6. coco_cashu_mint_quotes (legacy)
  const legacyMintQuoteRows = await db.all<MigratableLegacyMintQuoteRow>(
    'SELECT mintUrl, quote, state, request, amount, unit, expiry, pubkey FROM coco_cashu_mint_quotes',
  );
  const legacyMintQuoteGroups = new Map<
    string,
    { canonicalMintUrl: string; rows: MigratableLegacyMintQuoteRow[] }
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
    const existing = legacyMintQuoteGroups.get(groupKey);
    if (existing) {
      existing.rows.push(row);
    } else {
      legacyMintQuoteGroups.set(groupKey, {
        canonicalMintUrl: normalized.canonicalMintUrl,
        rows: [row],
      });
    }
  }
  const legacyMintQuoteMutations: GroupMutation<
    MigratableLegacyMintQuoteRow,
    MigratableLegacyMintQuoteRow
  >[] = [];
  for (const { canonicalMintUrl, rows } of legacyMintQuoteGroups.values()) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    if (rows.length === 1) {
      legacyMintQuoteMutations.push({
        canonicalMintUrl,
        sources: rows,
        merged: { ...rows[0]!, mintUrl: canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileLegacyMintQuoteRows(canonicalMintUrl, rows);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    legacyMintQuoteMutations.push({ canonicalMintUrl, sources: rows, merged: reconciled.merged });
  }

  // 7. coco_cashu_canonical_mint_quotes (unique on (mintUrl, quoteId))
  const canonicalMintQuoteRows = await db.all<MigratableCanonicalMintQuoteRow>(
    `SELECT mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey,
            quoteDataJson, amountPaid, amountIssued, remoteUpdatedAt,
            lastObservedRemoteState, lastObservedRemoteStateAt, reusable, createdAt, updatedAt
     FROM coco_cashu_canonical_mint_quotes`,
  );
  const canonicalMintQuoteGroups = new Map<
    string,
    { canonicalMintUrl: string; rows: MigratableCanonicalMintQuoteRow[] }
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
    const existing = canonicalMintQuoteGroups.get(groupKey);
    if (existing) {
      existing.rows.push(row);
    } else {
      canonicalMintQuoteGroups.set(groupKey, {
        canonicalMintUrl: normalized.canonicalMintUrl,
        rows: [row],
      });
    }
  }
  const canonicalMintQuoteMutations: GroupMutation<
    MigratableCanonicalMintQuoteRow,
    MigratableCanonicalMintQuoteRow
  >[] = [];
  for (const { canonicalMintUrl, rows } of canonicalMintQuoteGroups.values()) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    if (rows.length === 1) {
      canonicalMintQuoteMutations.push({
        canonicalMintUrl,
        sources: rows,
        merged: { ...rows[0]!, mintUrl: canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileCanonicalMintQuoteRows(canonicalMintUrl, rows);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    canonicalMintQuoteMutations.push({
      canonicalMintUrl,
      sources: rows,
      merged: reconciled.merged,
    });
  }

  // 8. coco_cashu_melt_quotes (unique on (mintUrl, quoteId))
  const meltQuoteRows = await db.all<MigratableMeltQuoteRow>(
    `SELECT mintUrl, method, quoteId, state, request, amount, unit, expiry, fee_reserve,
            payment_preimage, fee_options_json, outpoint, changeJson,
            lastObservedRemoteState, lastObservedRemoteStateAt, createdAt, updatedAt
     FROM coco_cashu_melt_quotes`,
  );
  const meltQuoteGroups = new Map<
    string,
    { canonicalMintUrl: string; rows: MigratableMeltQuoteRow[] }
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
    const existing = meltQuoteGroups.get(groupKey);
    if (existing) {
      existing.rows.push(row);
    } else {
      meltQuoteGroups.set(groupKey, { canonicalMintUrl: normalized.canonicalMintUrl, rows: [row] });
    }
  }
  const meltQuoteMutations: GroupMutation<MigratableMeltQuoteRow, MigratableMeltQuoteRow>[] = [];
  for (const { canonicalMintUrl, rows } of meltQuoteGroups.values()) {
    if (rows.length === 1 && rows[0]!.mintUrl === canonicalMintUrl) continue;
    if (rows.length === 1) {
      meltQuoteMutations.push({
        canonicalMintUrl,
        sources: rows,
        merged: { ...rows[0]!, mintUrl: canonicalMintUrl },
      });
      continue;
    }
    const reconciled = reconcileMeltQuoteRows(canonicalMintUrl, rows);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    meltQuoteMutations.push({ canonicalMintUrl, sources: rows, merged: reconciled.merged });
  }

  // 9. coco_cashu_history (unique send index on (mintUrl, operationId) + tokenJson.mint)
  const historyRows = await db.all<MigratableSendHistoryRow>(
    `SELECT id, mintUrl, type, unit, amount, createdAt, quoteId, state,
            paymentRequest, tokenJson, metadata, operationId
     FROM coco_cashu_history`,
  );
  const sendHistoryGroups = new Map<
    string,
    { canonicalMintUrl: string; rows: MigratableSendHistoryRow[] }
  >();
  const historyUpdates: Array<{ id: number; mintUrl: string; tokenJson: string | null }> = [];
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
      const existing = sendHistoryGroups.get(groupKey);
      if (existing) {
        existing.rows.push(row);
      } else {
        sendHistoryGroups.set(groupKey, {
          canonicalMintUrl: normalized.canonicalMintUrl,
          rows: [row],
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
        id: row.id,
        mintUrl: normalized.canonicalMintUrl,
        tokenJson: tokenRes.value,
      });
    }
  }

  for (const { canonicalMintUrl, rows } of sendHistoryGroups.values()) {
    if (rows.length === 1) {
      const row = rows[0]!;
      const tokenRes = normalizeTokenJsonMintUrl(
        'coco_cashu_history',
        row.operationId ?? String(row.id),
        row.tokenJson,
      );
      if (!tokenRes.ok) {
        conflicts.push(tokenRes.conflict);
        continue;
      }
      if (canonicalMintUrl !== row.mintUrl || tokenRes.changed) {
        historyUpdates.push({
          id: row.id,
          mintUrl: canonicalMintUrl,
          tokenJson: tokenRes.value,
        });
      }
      continue;
    }

    const reconciled = reconcileSendHistoryRows(canonicalMintUrl, rows);
    if (!reconciled.ok) {
      conflicts.push(reconciled.conflict);
      continue;
    }
    for (const row of rows) {
      if (row.id !== reconciled.merged.id) {
        historyDeleteIds.push(row.id);
      }
    }
    historyUpdates.push({
      id: reconciled.merged.id,
      mintUrl: reconciled.merged.mintUrl,
      tokenJson: reconciled.merged.tokenJson,
    });
  }

  // 10. coco_cashu_send_operations (mintUrl + tokenJson.mint)
  const sendOpRows = await db.all<SqlSendOperationRow>(
    'SELECT id, mintUrl, tokenJson FROM coco_cashu_send_operations',
  );
  const sendOpUpdates: Array<{ id: string; mintUrl: string; tokenJson: string | null }> = [];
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
        id: row.id,
        mintUrl: normalized.canonicalMintUrl,
        tokenJson: tokenRes.value,
      });
    }
  }

  // 11. coco_cashu_melt_operations (unique on (mintUrl, quoteId) WHERE quoteId IS NOT NULL)
  const meltOpRows = await db.all<SqlMeltOperationRow>(
    'SELECT id, mintUrl, quoteId FROM coco_cashu_melt_operations',
  );
  const meltOpQuoteGroups = new Map<
    string,
    { canonicalMintUrl: string; quoteId: string; rows: SqlMeltOperationRow[] }
  >();
  const meltOpUpdates: Array<{ id: string; mintUrl: string }> = [];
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
      meltOpUpdates.push({ id: row.id, mintUrl: normalized.canonicalMintUrl });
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

  // 12. Simple non-unique operation/attempt tables
  const simpleTables = [
    'coco_cashu_receive_operations',
    'coco_cashu_mint_operations',
    'coco_cashu_batch_mint_operations',
    'coco_cashu_payment_request_receive_attempts',
  ] as const;
  const simpleUpdatesByTable = new Map<string, Array<{ id: string; mintUrl: string }>>();
  for (const table of simpleTables) {
    const rows = await db.all<SqlSimpleMintUrlRow>(`SELECT id, mintUrl FROM ${table}`);
    const updates: Array<{ id: string; mintUrl: string }> = [];
    for (const row of rows) {
      const normalized = tryNormalizePersistedMintUrl(table, row.id, row.mintUrl);
      if (!normalized.ok) {
        conflicts.push(normalized.conflict);
        continue;
      }
      if (normalized.canonicalMintUrl !== row.mintUrl) {
        updates.push({ id: row.id, mintUrl: normalized.canonicalMintUrl });
      }
    }
    simpleUpdatesByTable.set(table, updates);
  }

  // 13. coco_cashu_batch_mint_members (unique on (operationId, mintUrl, quoteId))
  const batchMemberRows = await db.all<SqlBatchMintMemberRow>(
    'SELECT operationId, ordinal, mintUrl, quoteId FROM coco_cashu_batch_mint_members',
  );
  const batchMemberGroups = new Map<
    string,
    { canonicalMintUrl: string; operationId: string; quoteId: string; rows: SqlBatchMintMemberRow[] }
  >();
  const batchMemberUpdates: Array<{ operationId: string; ordinal: number; mintUrl: string }> = [];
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
      batchMemberUpdates.push({
        operationId: row.operationId,
        ordinal: row.ordinal,
        mintUrl: normalized.canonicalMintUrl,
      });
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
  const swapRows = await db.all<SqlMintSwapOperationRow>(
    `SELECT id, sourceQuoteMintUrl, sourceQuoteMethod, sourceQuoteId,
            destinationQuoteMintUrl, destinationQuoteMethod, destinationQuoteId, recordJson
     FROM coco_cashu_mint_swap_operations`,
  );
  const swapSourceGroups = new Map<
    string,
    { canonicalMintUrl: string; key: string; rows: SqlMintSwapOperationRow[] }
  >();
  const swapDestGroups = new Map<
    string,
    { canonicalMintUrl: string; key: string; rows: SqlMintSwapOperationRow[] }
  >();
  const swapUpdates: Array<{
    id: string;
    sourceQuoteMintUrl: string;
    destinationQuoteMintUrl: string;
    recordJson: string;
  }> = [];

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
        id: row.id,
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
  const prOpRows = await db.all<SqlPaymentRequestReceiveOperationRow>(
    'SELECT id, mintsJson FROM coco_cashu_payment_request_receive_operations',
  );
  const prOpUpdates: Array<{ id: string; mintsJson: string }> = [];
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
      prOpUpdates.push({ id: row.id, mintsJson: res.value });
    }
  }

  // Phase 2: Fail closed before performing any writes if any conflict requires manual intervention.
  assertNoMintUrlMigrationConflicts(conflicts);

  // Phase 3: Apply all planned updates and reconciliations atomically.
  for (const { sources, merged } of mintMutations) {
    for (const source of sources) {
      await db.run('DELETE FROM coco_cashu_mints WHERE mintUrl = ?', [source.mintUrl]);
    }
    await db.run(
      `INSERT INTO coco_cashu_mints (mintUrl, name, mintInfo, createdAt, updatedAt, trusted)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        merged.mintUrl,
        merged.name,
        merged.mintInfo,
        merged.createdAt,
        merged.updatedAt,
        merged.trusted ? 1 : 0,
      ],
    );
  }

  for (const { sources, merged } of keysetMutations) {
    for (const source of sources) {
      await db.run('DELETE FROM coco_cashu_keysets WHERE mintUrl = ? AND id = ?', [
        source.mintUrl,
        source.id,
      ]);
    }
    await db.run(
      `INSERT INTO coco_cashu_keysets (mintUrl, id, keypairs, active, feePpk, updatedAt, unit, finalExpiry)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        merged.mintUrl,
        merged.id,
        merged.keypairs,
        merged.active,
        merged.feePpk,
        merged.updatedAt,
        merged.unit,
        merged.finalExpiry,
      ],
    );
  }

  for (const { sources, merged } of counterMutations) {
    for (const source of sources) {
      await db.run('DELETE FROM coco_cashu_counters WHERE mintUrl = ? AND keysetId = ?', [
        source.mintUrl,
        source.keysetId,
      ]);
    }
    await db.run(
      'INSERT INTO coco_cashu_counters (mintUrl, keysetId, counter) VALUES (?, ?, ?)',
      [merged.mintUrl, merged.keysetId, merged.counter],
    );
  }

  for (const { sources, merged } of authMutations) {
    for (const source of sources) {
      await db.run('DELETE FROM coco_cashu_auth_sessions WHERE mintUrl = ?', [source.mintUrl]);
    }
    await db.run(
      `INSERT INTO coco_cashu_auth_sessions (mintUrl, accessToken, refreshToken, expiresAt, scope, batPoolJson)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        merged.mintUrl,
        merged.accessToken,
        merged.refreshToken,
        merged.expiresAt,
        merged.scope,
        merged.batPoolJson,
      ],
    );
  }

  for (const { sources, merged } of proofMutations) {
    for (const source of sources) {
      await db.run('DELETE FROM coco_cashu_proofs WHERE mintUrl = ? AND secret = ?', [
        source.mintUrl,
        source.secret,
      ]);
    }
    await db.run(
      `INSERT INTO coco_cashu_proofs (
         mintUrl, id, unit, amount, secret, C, dleqJson, witnessJson, state, createdAt,
         usedByOperationId, createdByOperationId
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        merged.mintUrl,
        merged.id,
        merged.unit ?? 'sat',
        String(merged.amount),
        merged.secret,
        merged.C,
        merged.dleqJson,
        merged.witnessJson,
        merged.state,
        merged.createdAt,
        merged.usedByOperationId,
        merged.createdByOperationId,
      ],
    );
  }

  for (const { sources, merged } of legacyMintQuoteMutations) {
    for (const source of sources) {
      await db.run('DELETE FROM coco_cashu_mint_quotes WHERE mintUrl = ? AND quote = ?', [
        source.mintUrl,
        source.quote,
      ]);
    }
    await db.run(
      `INSERT INTO coco_cashu_mint_quotes (mintUrl, quote, state, request, amount, unit, expiry, pubkey)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        merged.mintUrl,
        merged.quote,
        merged.state,
        merged.request,
        String(merged.amount),
        merged.unit,
        merged.expiry,
        merged.pubkey,
      ],
    );
  }

  for (const { sources, merged } of canonicalMintQuoteMutations) {
    for (const source of sources) {
      await db.run(
        'DELETE FROM coco_cashu_canonical_mint_quotes WHERE mintUrl = ? AND method = ? AND quoteId = ?',
        [source.mintUrl, source.method, source.quoteId],
      );
    }
    await db.run(
      `INSERT INTO coco_cashu_canonical_mint_quotes (
         mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey,
         quoteDataJson, amountPaid, amountIssued, remoteUpdatedAt,
         lastObservedRemoteState, lastObservedRemoteStateAt, reusable, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        merged.mintUrl,
        merged.method,
        merged.quoteId,
        merged.state,
        merged.request,
        merged.amount == null ? null : String(merged.amount),
        merged.unit,
        merged.expiry,
        merged.pubkey,
        merged.quoteDataJson ?? '{}',
        String(merged.amountPaid),
        String(merged.amountIssued),
        merged.remoteUpdatedAt,
        merged.lastObservedRemoteState,
        merged.lastObservedRemoteStateAt,
        merged.reusable,
        merged.createdAt,
        merged.updatedAt,
      ],
    );
  }

  for (const { sources, merged } of meltQuoteMutations) {
    for (const source of sources) {
      await db.run(
        'DELETE FROM coco_cashu_melt_quotes WHERE mintUrl = ? AND method = ? AND quoteId = ?',
        [source.mintUrl, source.method, source.quoteId],
      );
    }
    await db.run(
      `INSERT INTO coco_cashu_melt_quotes (
         mintUrl, method, quoteId, state, request, amount, unit, expiry, fee_reserve,
         payment_preimage, fee_options_json, outpoint, changeJson,
         lastObservedRemoteState, lastObservedRemoteStateAt, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        merged.mintUrl,
        merged.method,
        merged.quoteId,
        merged.state,
        merged.request,
        String(merged.amount),
        merged.unit,
        merged.expiry,
        merged.fee_reserve == null ? null : String(merged.fee_reserve),
        merged.payment_preimage,
        merged.fee_options_json,
        merged.outpoint,
        merged.changeJson,
        merged.lastObservedRemoteState,
        merged.lastObservedRemoteStateAt,
        merged.createdAt,
        merged.updatedAt,
      ],
    );
  }

  for (const id of historyDeleteIds) {
    await db.run('DELETE FROM coco_cashu_history WHERE id = ?', [id]);
  }
  for (const update of historyUpdates) {
    await db.run('UPDATE coco_cashu_history SET mintUrl = ?, tokenJson = ? WHERE id = ?', [
      update.mintUrl,
      update.tokenJson,
      update.id,
    ]);
  }

  for (const update of sendOpUpdates) {
    await db.run('UPDATE coco_cashu_send_operations SET mintUrl = ?, tokenJson = ? WHERE id = ?', [
      update.mintUrl,
      update.tokenJson,
      update.id,
    ]);
  }

  for (const update of meltOpUpdates) {
    await db.run('UPDATE coco_cashu_melt_operations SET mintUrl = ? WHERE id = ?', [
      update.mintUrl,
      update.id,
    ]);
  }

  for (const [table, updates] of simpleUpdatesByTable) {
    for (const update of updates) {
      await db.run(`UPDATE ${table} SET mintUrl = ? WHERE id = ?`, [update.mintUrl, update.id]);
    }
  }

  for (const update of batchMemberUpdates) {
    await db.run(
      'UPDATE coco_cashu_batch_mint_members SET mintUrl = ? WHERE operationId = ? AND ordinal = ?',
      [update.mintUrl, update.operationId, update.ordinal],
    );
  }

  for (const update of swapUpdates) {
    await db.run(
      `UPDATE coco_cashu_mint_swap_operations
       SET sourceQuoteMintUrl = ?, destinationQuoteMintUrl = ?, recordJson = ?
       WHERE id = ?`,
      [update.sourceQuoteMintUrl, update.destinationQuoteMintUrl, update.recordJson, update.id],
    );
  }

  for (const update of prOpUpdates) {
    await db.run(
      'UPDATE coco_cashu_payment_request_receive_operations SET mintsJson = ? WHERE id = ?',
      [update.mintsJson, update.id],
    );
  }
}
