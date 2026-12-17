import {
  planMintUrlMigration,
  type MigratableAuthSessionRow,
  type MigratableBatchMintMemberRow,
  type MigratableCanonicalMintQuoteRow,
  type MigratableCounterRow,
  type MigratableKeysetRow,
  type MigratableLegacyMintQuoteRow,
  type MigratableMeltOperationRow,
  type MigratableMeltQuoteRow,
  type MigratableMintSwapOperationRow,
  type MigratablePaymentRequestReceiveOperationRow,
  type MigratableProofRow,
  type MigratableSendHistoryRow,
  type MigratableSendOperationRow,
  type MigratableSimpleMintUrlRow,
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

/**
 * Migration `047_canonicalize_mint_urls`:
 * Loads a snapshot of all mint-URL-bearing tables, delegates planning and conflict detection
 * to core's `planMintUrlMigration()`, and applies the resulting plan atomically inside the
 * enclosing migration transaction.
 */
export async function canonicalizePersistedMintUrls(db: SqlDatabase): Promise<void> {
  const mintRows = await db.all<SqlMintRow>(
    'SELECT mintUrl, name, mintInfo, createdAt, updatedAt, trusted FROM coco_cashu_mints',
  );

  const plan = planMintUrlMigration({
    mints: mintRows.map((row) => ({ ...row, trusted: row.trusted === 1 })),
    keysets: await db.all<MigratableKeysetRow>(
      'SELECT mintUrl, id, unit, keypairs, active, feePpk, finalExpiry, updatedAt FROM coco_cashu_keysets',
    ),
    counters: await db.all<MigratableCounterRow>(
      'SELECT mintUrl, keysetId, counter FROM coco_cashu_counters',
    ),
    authSessions: await db.all<MigratableAuthSessionRow>(
      'SELECT mintUrl, accessToken, refreshToken, expiresAt, scope, batPoolJson FROM coco_cashu_auth_sessions',
    ),
    proofs: await db.all<MigratableProofRow>(
      `SELECT mintUrl, id, unit, amount, secret, C, dleqJson, witnessJson, state, createdAt,
              usedByOperationId, createdByOperationId
       FROM coco_cashu_proofs`,
    ),
    legacyMintQuotes: await db.all<MigratableLegacyMintQuoteRow>(
      'SELECT mintUrl, quote, state, request, amount, unit, expiry, pubkey FROM coco_cashu_mint_quotes',
    ),
    canonicalMintQuotes: await db.all<MigratableCanonicalMintQuoteRow>(
      `SELECT mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey,
              quoteDataJson, amountPaid, amountIssued, remoteUpdatedAt,
              lastObservedRemoteState, lastObservedRemoteStateAt, reusable, createdAt, updatedAt
       FROM coco_cashu_canonical_mint_quotes`,
    ),
    meltQuotes: await db.all<MigratableMeltQuoteRow>(
      `SELECT mintUrl, method, quoteId, state, request, amount, unit, expiry, fee_reserve,
              payment_preimage, fee_options_json, outpoint, changeJson,
              lastObservedRemoteState, lastObservedRemoteStateAt, createdAt, updatedAt
       FROM coco_cashu_melt_quotes`,
    ),
    history: await db.all<MigratableSendHistoryRow>(
      `SELECT id, mintUrl, type, unit, amount, createdAt, quoteId, state,
              paymentRequest, tokenJson, metadata, operationId
       FROM coco_cashu_history`,
    ),
    sendOperations: await db.all<MigratableSendOperationRow>(
      'SELECT id, mintUrl, tokenJson FROM coco_cashu_send_operations',
    ),
    meltOperations: await db.all<MigratableMeltOperationRow>(
      'SELECT id, mintUrl, quoteId FROM coco_cashu_melt_operations',
    ),
    receiveOperations: await db.all<MigratableSimpleMintUrlRow>(
      'SELECT id, mintUrl FROM coco_cashu_receive_operations',
    ),
    mintOperations: await db.all<MigratableSimpleMintUrlRow>(
      'SELECT id, mintUrl FROM coco_cashu_mint_operations',
    ),
    batchMintOperations: await db.all<MigratableSimpleMintUrlRow>(
      'SELECT id, mintUrl FROM coco_cashu_batch_mint_operations',
    ),
    batchMintMembers: await db.all<MigratableBatchMintMemberRow>(
      'SELECT operationId, ordinal, mintUrl, quoteId FROM coco_cashu_batch_mint_members',
    ),
    mintSwapOperations: await db.all<MigratableMintSwapOperationRow>(
      `SELECT id, sourceQuoteMintUrl, sourceQuoteMethod, sourceQuoteId,
              destinationQuoteMintUrl, destinationQuoteMethod, destinationQuoteId, recordJson
       FROM coco_cashu_mint_swap_operations`,
    ),
    paymentRequestReceiveOperations: await db.all<MigratablePaymentRequestReceiveOperationRow>(
      'SELECT id, mintsJson FROM coco_cashu_payment_request_receive_operations',
    ),
    paymentRequestReceiveAttempts: await db.all<MigratableSimpleMintUrlRow>(
      'SELECT id, mintUrl FROM coco_cashu_payment_request_receive_attempts',
    ),
  });

  for (const { sources, merged } of plan.mints) {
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

  for (const { sources, merged } of plan.keysets) {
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

  for (const { sources, merged } of plan.counters) {
    for (const source of sources) {
      await db.run('DELETE FROM coco_cashu_counters WHERE mintUrl = ? AND keysetId = ?', [
        source.mintUrl,
        source.keysetId,
      ]);
    }
    await db.run('INSERT INTO coco_cashu_counters (mintUrl, keysetId, counter) VALUES (?, ?, ?)', [
      merged.mintUrl,
      merged.keysetId,
      merged.counter,
    ]);
  }

  for (const { sources, merged } of plan.authSessions) {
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

  for (const { sources, merged } of plan.proofs) {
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

  for (const { sources, merged } of plan.legacyMintQuotes) {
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

  for (const { sources, merged } of plan.canonicalMintQuotes) {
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

  for (const { sources, merged } of plan.meltQuotes) {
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

  for (const id of plan.historyDeletes) {
    await db.run('DELETE FROM coco_cashu_history WHERE id = ?', [id]);
  }
  for (const update of plan.historyUpdates) {
    await db.run('UPDATE coco_cashu_history SET mintUrl = ?, tokenJson = ? WHERE id = ?', [
      update.mintUrl,
      update.tokenJson,
      update.id,
    ]);
  }

  for (const update of plan.sendOperations) {
    await db.run('UPDATE coco_cashu_send_operations SET mintUrl = ?, tokenJson = ? WHERE id = ?', [
      update.mintUrl,
      update.tokenJson,
      update.id,
    ]);
  }

  const simpleUpdates: ReadonlyArray<
    readonly [string, readonly { id: string; mintUrl: string }[]]
  > = [
    ['coco_cashu_melt_operations', plan.meltOperations],
    ['coco_cashu_receive_operations', plan.receiveOperations],
    ['coco_cashu_mint_operations', plan.mintOperations],
    ['coco_cashu_batch_mint_operations', plan.batchMintOperations],
    ['coco_cashu_payment_request_receive_attempts', plan.paymentRequestReceiveAttempts],
  ];
  for (const [table, updates] of simpleUpdates) {
    for (const update of updates) {
      await db.run(`UPDATE ${table} SET mintUrl = ? WHERE id = ?`, [update.mintUrl, update.id]);
    }
  }

  for (const update of plan.batchMintMembers) {
    await db.run(
      'UPDATE coco_cashu_batch_mint_members SET mintUrl = ? WHERE operationId = ? AND ordinal = ?',
      [update.mintUrl, update.operationId, update.ordinal],
    );
  }

  for (const update of plan.mintSwapOperations) {
    await db.run(
      `UPDATE coco_cashu_mint_swap_operations
       SET sourceQuoteMintUrl = ?, destinationQuoteMintUrl = ?, recordJson = ?
       WHERE id = ?`,
      [update.sourceQuoteMintUrl, update.destinationQuoteMintUrl, update.recordJson, update.id],
    );
  }

  for (const update of plan.paymentRequestReceiveOperations) {
    await db.run(
      'UPDATE coco_cashu_payment_request_receive_operations SET mintsJson = ? WHERE id = ?',
      [update.mintsJson, update.id],
    );
  }
}
