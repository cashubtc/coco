/// <reference types="bun" />

import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { initializeCoco, MintUrlMigrationConflictError } from '@cashu/coco-core';
import { SqlStorageRepositories } from '../repositories.ts';
import {
  ensureSchemaUpTo,
  MIGRATIONS,
  SqliteKeyRingRepository,
  SqliteMintQuoteRepository,
  type SqlDatabase,
} from '../index.ts';
import { createBunSqlDatabase } from './bunSqlDatabase.ts';

const EXPECTED_MIGRATION_IDS = [
  '001_initial',
  '002_melt_quotes',
  '003_history',
  '004_mint_trusted_field',
  '005_keyset_unit_field',
  '006_keypairs',
  '007_normalize_mint_urls',
  '008_send_operations',
  '009_history_send_operation',
  '010_rename_completed_to_finalized',
  '011_melt_operations',
  '012_send_operations_method',
  '013_receive_operations',
  '014_send_operations_token',
  '015_reset_keysets_for_string_denoms',
  '016_melt_settlement_amounts',
  '017_auth_sessions',
  '018_mint_operations',
  '019_mint_operations_pending_lifecycle',
  '020_mint_operations_failed_state',
  '021_melt_finalized_data',
  '022_melt_operation_unit',
  '023_receive_operation_unit',
  '024_amount_columns_text',
  '025_proof_unit',
  '026_send_operation_unit',
  '027_payment_request_receive',
  '028_history_projection_indexes',
  '029_backfill_send_operation_tokens',
  '030_method_aware_mint_quotes',
  '031_method_aware_melt_quotes',
  '032_onchain_melt_quotes',
  '032_mint_quote_method_data',
  '033_keypair_purpose',
  '034_clean_unquoted_mint_operations',
  '035_duplicate_quote_ids',
  '036_quote_identity_unique_indexes',
  '037_mint_quote_accounting',
  '038_keypair_derivation_allocations',
  '039_send_operation_revision',
  '040_send_execution_memo',
  '041_send_reclaim_data',
  '042_mint_swap_operations',
  '043_pending_proofs',
  '044_receive_operation_revision',
  '045_batch_mint_operations',
  '046_keyset_final_expiry',
  '047_canonicalize_mint_urls',
] as const;

async function allocateP2pkKey(db: SqlDatabase) {
  const manager = await initializeCoco({
    repo: new SqlStorageRepositories({ database: db }),
    seedGetter: async () => new Uint8Array(64),
    watchers: {
      mintOperationWatcher: { disabled: true },
      meltQuoteWatcher: { disabled: true },
      proofStateWatcher: { disabled: true },
    },
    processors: {
      mintOperationProcessor: { disabled: true },
      meltSettlementProcessor: { disabled: true },
      mintSwapOperationProcessor: { disabled: true },
    },
  });
  try {
    return await manager.keyring.generateKeyPair(true);
  } finally {
    await manager.dispose();
  }
}

const RECEIVE_OPERATIONS_SQL = `
  CREATE TABLE IF NOT EXISTS coco_cashu_receive_operations (
    id TEXT PRIMARY KEY,
    mintUrl TEXT NOT NULL,
    amount INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('init', 'prepared', 'executing', 'finalized', 'rolled_back')),
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    error TEXT,
    fee INTEGER,
    inputProofsJson TEXT NOT NULL,
    outputDataJson TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_coco_cashu_receive_operations_state
    ON coco_cashu_receive_operations(state);
  CREATE INDEX IF NOT EXISTS idx_coco_cashu_receive_operations_mint
    ON coco_cashu_receive_operations(mintUrl);
`;

async function getMigrationIds(db: SqlDatabase): Promise<string[]> {
  const rows = await db.all<{ id: string }>('SELECT id FROM coco_cashu_migrations ORDER BY id ASC');

  return rows.map((row) => row.id);
}

async function getColumnNames(db: SqlDatabase, tableName: string): Promise<string[]> {
  const rows = await db.all<{ name: string }>(`PRAGMA table_info(${tableName})`);

  return rows.map((row) => row.name);
}

async function getColumnTypes(db: SqlDatabase, tableName: string): Promise<Record<string, string>> {
  const rows = await db.all<{ name: string; type: string }>(`PRAGMA table_info(${tableName})`);

  return Object.fromEntries(rows.map((row) => [row.name, row.type]));
}

async function getIndexNames(db: SqlDatabase, tableName: string): Promise<string[]> {
  const rows = await db.all<{ name: string }>(`PRAGMA index_list(${tableName})`);

  return rows.map((row) => row.name);
}

async function insertMeltOperationRow(db: SqlDatabase, id: string, quoteId: string): Promise<void> {
  await db.run(
    `INSERT INTO coco_cashu_melt_operations
      (id, mintUrl, state, createdAt, updatedAt, method, methodDataJson, quoteId, unit)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, 'https://mint.test', 'init', 1, 1, 'bolt11', '{}', quoteId, 'sat'],
  );
}

const LEGACY_SEND_TOKEN = {
  mint: 'https://mint.test',
  proofs: [{ id: 'keyset-1', amount: '100', secret: 'send-secret', C: 'C_send' }],
  unit: 'sat',
};

async function seedSendOperationWithLegacyToken(db: SqlDatabase): Promise<void> {
  await db.run(
    `INSERT INTO coco_cashu_send_operations
      (id, mintUrl, amount, unit, state, createdAt, updatedAt, error, method, methodDataJson,
       needsSwap, fee, inputAmount, inputProofSecretsJson, outputDataJson, tokenJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'send-op-token-backfill',
      'https://mint.test',
      '100',
      'usd',
      'pending',
      2,
      3,
      null,
      'default',
      '{}',
      0,
      '0',
      '100',
      '["secret-1"]',
      null,
      null,
    ],
  );

  await db.run(
    `INSERT INTO coco_cashu_history
      (mintUrl, type, unit, amount, createdAt, state, tokenJson, operationId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'https://mint.test',
      'send',
      'sat',
      '100',
      1_000,
      'pending',
      JSON.stringify(LEGACY_SEND_TOKEN),
      'send-op-token-backfill',
    ],
  );
}

async function expectUniqueViolation(fn: () => Promise<void>): Promise<void> {
  let rejection: unknown;
  try {
    await fn();
  } catch (error) {
    rejection = error;
  }

  expect(String(rejection).toLowerCase()).toContain('unique');
}

function itWithDatabase(name: string, fn: (db: SqlDatabase) => Promise<void>): void {
  it(name, async () => {
    const database = new Database(':memory:');
    const db = createBunSqlDatabase(database);
    try {
      await fn(db);
    } finally {
      database.close();
    }
  });
}

describe('shared SQL schema migrations', () => {
  itWithDatabase('preserves the migration list and applies all migration ids', async (db) => {
    expect(MIGRATIONS.map((migration) => migration.id)).toEqual(EXPECTED_MIGRATION_IDS);

    await ensureSchemaUpTo(db);

    const ids = await getMigrationIds(db);
    expect(ids).toEqual(
      [...EXPECTED_MIGRATION_IDS, '012_receive_operations', '013_send_operations_method'].sort(),
    );

    const busyTimeout = await db.get<{ timeout: number }>('PRAGMA busy_timeout');
    expect(busyTimeout?.timeout).toBe(5000);
  });

  itWithDatabase('backfills legacy Send operation revisions to zero', async (db) => {
    await ensureSchemaUpTo(db, '039_send_operation_revision');
    await db.run(
      `INSERT INTO coco_cashu_send_operations
        (id, mintUrl, amount, unit, state, createdAt, updatedAt, method, methodDataJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['legacy-send', 'https://mint.test', '10', 'sat', 'init', 1, 1, 'default', '{}'],
    );

    await ensureSchemaUpTo(db);

    expect(
      await db.get<{ revision: number }>(
        'SELECT revision FROM coco_cashu_send_operations WHERE id = ?',
        ['legacy-send'],
      ),
    ).toEqual({ revision: 0 });
  });

  itWithDatabase('keeps legacy Send execution memos empty', async (db) => {
    await ensureSchemaUpTo(db, '040_send_execution_memo');
    await db.run(
      `INSERT INTO coco_cashu_send_operations
        (id, mintUrl, amount, unit, state, createdAt, updatedAt, method, methodDataJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['legacy-send-memo', 'https://mint.test', '10', 'sat', 'init', 1, 1, 'default', '{}'],
    );

    await ensureSchemaUpTo(db);

    expect(
      await db.get<{ executionMemo: string | null }>(
        'SELECT executionMemo FROM coco_cashu_send_operations WHERE id = ?',
        ['legacy-send-memo'],
      ),
    ).toEqual({ executionMemo: null });
  });

  itWithDatabase(
    'preserves pre-refactor Send recovery material when adding reclaim data',
    async (db) => {
      await ensureSchemaUpTo(db, '041_send_reclaim_data');
      await db.run(
        `INSERT INTO coco_cashu_send_operations
      (id, mintUrl, amount, unit, state, createdAt, updatedAt, method, methodDataJson, needsSwap, fee, inputAmount, inputProofSecretsJson, outputDataJson, executionMemo, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'legacy-executing',
          'https://mint.test',
          '10',
          'sat',
          'executing',
          1,
          1,
          'default',
          '{}',
          1,
          '0',
          '10',
          '["original-input"]',
          '{"keep":[],"send":[]}',
          'saved memo',
          7,
        ],
      );
      await ensureSchemaUpTo(db);
      expect(
        await db.get(
          'SELECT state, inputProofSecretsJson, outputDataJson, executionMemo, revision, reclaimDataJson FROM coco_cashu_send_operations WHERE id = ?',
          ['legacy-executing'],
        ),
      ).toEqual({
        state: 'executing',
        inputProofSecretsJson: '["original-input"]',
        outputDataJson: '{"keep":[],"send":[]}',
        executionMemo: 'saved memo',
        revision: 7,
        reclaimDataJson: null,
      });
    },
  );

  itWithDatabase('backfills per-purpose keypair derivation allocations', async (db) => {
    await ensureSchemaUpTo(db, '038_keypair_derivation_allocations');

    const rows = [
      ['p2pk-0', 0, 'p2pk'],
      ['p2pk-6', 6, 'p2pk'],
      ['quote-0', 0, 'nut20_mint_quote'],
      ['quote-3', 3, 'nut20_mint_quote'],
    ] as const;
    for (const [publicKey, derivationIndex, purpose] of rows) {
      await db.run(
        `INSERT INTO coco_cashu_keypairs
          (publicKey, secretKey, createdAt, derivationIndex, purpose)
         VALUES (?, ?, ?, ?, ?)`,
        [publicKey, '01'.repeat(32), derivationIndex, derivationIndex, purpose],
      );
    }

    await ensureSchemaUpTo(db);

    expect(
      await db.all<{ purpose: string; lastAllocatedIndex: number }>(
        `SELECT purpose, lastAllocatedIndex
         FROM coco_cashu_keypair_derivation_allocations
         ORDER BY purpose`,
      ),
    ).toEqual([
      { purpose: 'nut20_mint_quote', lastAllocatedIndex: 3 },
      { purpose: 'p2pk', lastAllocatedIndex: 6 },
    ]);

    const repository = new SqliteKeyRingRepository(db);
    await expect(allocateP2pkKey(db)).resolves.toMatchObject({ derivationIndex: 7 });
    expect(await repository.getLastAllocatedIndex('nut20_mint_quote')).toBe(3);
    expect(await repository.getHighestStoredDerivationIndex('nut20_mint_quote')).toBe(3);
  });

  itWithDatabase('installs only the Mint Swap parent schema and required indexes', async (db) => {
    await ensureSchemaUpTo(db, '042_mint_swap_operations');
    expect(
      await db.get(`SELECT name FROM sqlite_master WHERE name = 'coco_cashu_mint_swap_operations'`),
    ).toBeUndefined();

    await ensureSchemaUpTo(db);

    expect(await getColumnNames(db, 'coco_cashu_mint_swap_operations')).toEqual([
      'id',
      'state',
      'revision',
      'nextAttemptAt',
      'createdAt',
      'updatedAt',
      'sourceQuoteMintUrl',
      'sourceQuoteMethod',
      'sourceQuoteId',
      'destinationQuoteMintUrl',
      'destinationQuoteMethod',
      'destinationQuoteId',
      'sourceOperationId',
      'destinationOperationId',
      'recordJson',
    ]);
    expect(await getIndexNames(db, 'coco_cashu_mint_swap_operations')).toEqual(
      expect.arrayContaining([
        'ux_coco_cashu_mint_swap_source_quote',
        'ux_coco_cashu_mint_swap_destination_quote',
        'ux_coco_cashu_mint_swap_source_child',
        'ux_coco_cashu_mint_swap_destination_child',
        'idx_coco_cashu_mint_swap_state_revision',
        'idx_coco_cashu_mint_swap_state_due',
      ]),
    );
    expect(
      await db.get(`SELECT name FROM sqlite_master WHERE name LIKE '%operation_event_outbox%'`),
    ).toBeUndefined();
    expect(await getColumnNames(db, 'coco_cashu_melt_operations')).not.toEqual(
      expect.arrayContaining(['parentSwapOperationId', 'parentExecutionPhase']),
    );
    expect(await getColumnNames(db, 'coco_cashu_mint_operations')).not.toContain(
      'parentSwapOperationId',
    );
  });

  itWithDatabase('normalizes pre-purpose keypairs before allocation backfill', async (db) => {
    await ensureSchemaUpTo(db, '033_keypair_purpose');
    await db.run(
      `INSERT INTO coco_cashu_keypairs (publicKey, secretKey, createdAt, derivationIndex)
       VALUES (?, ?, ?, ?)`,
      ['legacy-p2pk', '02'.repeat(32), 1, 12],
    );

    await ensureSchemaUpTo(db);

    expect(
      await db.get<{ purpose: string; lastAllocatedIndex: number }>(
        `SELECT purpose, lastAllocatedIndex
         FROM coco_cashu_keypair_derivation_allocations
         WHERE purpose = 'p2pk'`,
      ),
    ).toEqual({ purpose: 'p2pk', lastAllocatedIndex: 12 });
    await expect(allocateP2pkKey(db)).resolves.toMatchObject({ derivationIndex: 13 });
  });

  itWithDatabase('rolls back a saved keypair when the high-water write fails', async (db) => {
    await ensureSchemaUpTo(db);
    await db.exec(`
      CREATE TRIGGER fail_keypair_high_water
      BEFORE INSERT ON coco_cashu_keypair_derivation_allocations
      WHEN NEW.lastAllocatedIndex >= 0
      BEGIN
        SELECT RAISE(ABORT, 'forced high-water failure');
      END;
    `);

    await expect(allocateP2pkKey(db)).rejects.toThrow('forced high-water failure');
    expect(
      await db.get(
        `SELECT purpose FROM coco_cashu_keypair_derivation_allocations WHERE purpose = 'p2pk'`,
      ),
    ).toBeUndefined();

    expect(await db.get(`SELECT publicKey FROM coco_cashu_keypairs LIMIT 1`)).toBeUndefined();

    await db.exec('DROP TRIGGER fail_keypair_high_water');
    await expect(allocateP2pkKey(db)).resolves.toMatchObject({ derivationIndex: 0 });
  });

  itWithDatabase(
    'backfills canonical Mint Quote Accounting without inventing remote time',
    async (db) => {
      await ensureSchemaUpTo(db, '037_mint_quote_accounting');

      const rows = [
        ['bolt11-unpaid', 'bolt11', 'UNPAID', '10', '{}', 0],
        ['bolt11-paid', 'bolt11', 'PAID', '10', '{}', 0],
        ['bolt11-issued', 'bolt11', 'ISSUED', '10', '{}', 0],
        [
          'onchain-reusable',
          'onchain',
          null,
          null,
          JSON.stringify({ pubkey: '02', amountPaid: '21', amountIssued: '8' }),
          1,
        ],
        ['onchain-malformed', 'onchain', null, null, '{not-json', 1],
      ] as const;

      for (const [quoteId, method, state, amount, quoteDataJson, reusable] of rows) {
        await db.run(
          `INSERT INTO coco_cashu_canonical_mint_quotes
          (mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey, quoteDataJson,
           lastObservedRemoteState, lastObservedRemoteStateAt, reusable, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            'https://mint.test',
            method,
            quoteId,
            state,
            `request-${quoteId}`,
            amount,
            'sat',
            null,
            method === 'onchain' ? '02' : null,
            quoteDataJson,
            state,
            123_000,
            reusable,
            1,
            2,
          ],
        );
      }

      await ensureSchemaUpTo(db);

      const migrated = await db.all<{
        quoteId: string;
        amountPaid: string;
        amountIssued: string;
        remoteUpdatedAt: number | null;
      }>(
        `SELECT quoteId, amountPaid, amountIssued, remoteUpdatedAt
       FROM coco_cashu_canonical_mint_quotes ORDER BY quoteId`,
      );

      expect(migrated).toEqual([
        {
          quoteId: 'bolt11-issued',
          amountPaid: '10',
          amountIssued: '10',
          remoteUpdatedAt: null,
        },
        {
          quoteId: 'bolt11-paid',
          amountPaid: '10',
          amountIssued: '0',
          remoteUpdatedAt: null,
        },
        {
          quoteId: 'bolt11-unpaid',
          amountPaid: '0',
          amountIssued: '0',
          remoteUpdatedAt: null,
        },
        {
          quoteId: 'onchain-malformed',
          amountPaid: '0',
          amountIssued: '0',
          remoteUpdatedAt: null,
        },
        {
          quoteId: 'onchain-reusable',
          amountPaid: '21',
          amountIssued: '8',
          remoteUpdatedAt: null,
        },
      ]);

      const mintQuoteRepository = new SqliteMintQuoteRepository(db);
      const malformed = await mintQuoteRepository.getMintQuote(
        'https://mint.test',
        'onchain',
        'onchain-malformed',
      );
      expect(malformed?.method).toBe('onchain');
      expect(malformed?.amountPaid.toString()).toBe('0');
      expect(malformed?.amountIssued.toString()).toBe('0');
    },
  );

  itWithDatabase('upgrades mint operations to allow failed state persistence', async (db) => {
    await ensureSchemaUpTo(db, '020_mint_operations_failed_state');

    await db.run(
      `INSERT INTO coco_cashu_mint_operations
        (id, mintUrl, quoteId, state, createdAt, updatedAt, error, method, methodDataJson, amount, outputDataJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'mint-op-1',
        'https://mint.test',
        'quote-1',
        'executing',
        1,
        2,
        null,
        'bolt11',
        '{}',
        100,
        JSON.stringify({ keep: [], send: [] }),
      ],
    );

    await ensureSchemaUpTo(db);

    await db.run(
      `UPDATE coco_cashu_mint_operations
       SET state = ?, error = ?, unit = ?, request = ?, expiry = ?
       WHERE id = ?`,
      ['failed', 'quote expired', 'sat', 'lnbc1test', 1_730_000_000, 'mint-op-1'],
    );

    const row = await db.get<{
      state: string;
      error: string;
      unit: string;
      request: string;
      expiry: number;
    }>(
      `SELECT state, error, unit, request, expiry
       FROM coco_cashu_mint_operations
       WHERE id = ?`,
      ['mint-op-1'],
    );

    expect(row).toEqual({
      state: 'failed',
      error: 'quote expired',
      unit: 'sat',
      request: 'lnbc1test',
      expiry: 1_730_000_000,
    });
  });

  itWithDatabase('accepts databases with old sqlite-bun swapped migration ids', async (db) => {
    await ensureSchemaUpTo(db, '012_send_operations_method');
    await db.exec(RECEIVE_OPERATIONS_SQL);
    await db.run(
      `ALTER TABLE coco_cashu_send_operations ADD COLUMN method TEXT NOT NULL DEFAULT 'default'`,
    );
    await db.run(
      `ALTER TABLE coco_cashu_send_operations ADD COLUMN methodDataJson TEXT NOT NULL DEFAULT '{}'`,
    );
    await db.run('INSERT INTO coco_cashu_migrations (id, appliedAt) VALUES (?, ?)', [
      '012_receive_operations',
      1,
    ]);
    await db.run('INSERT INTO coco_cashu_migrations (id, appliedAt) VALUES (?, ?)', [
      '013_send_operations_method',
      1,
    ]);

    await ensureSchemaUpTo(db);

    expect(await getMigrationIds(db)).toEqual(
      expect.arrayContaining([
        '012_send_operations_method',
        '013_send_operations_method',
        '012_receive_operations',
        '013_receive_operations',
      ]),
    );
  });

  itWithDatabase(
    'continues old sqlite-bun databases stopped after receive operations',
    async (db) => {
      await ensureSchemaUpTo(db, '012_send_operations_method');
      await db.exec(RECEIVE_OPERATIONS_SQL);
      await db.run('INSERT INTO coco_cashu_migrations (id, appliedAt) VALUES (?, ?)', [
        '012_receive_operations',
        1,
      ]);

      await ensureSchemaUpTo(db);

      expect(await getColumnNames(db, 'coco_cashu_send_operations')).toEqual(
        expect.arrayContaining(['method', 'methodDataJson', 'tokenJson']),
      );
      expect(await getColumnNames(db, 'coco_cashu_receive_operations')).toEqual(
        expect.arrayContaining(['unit']),
      );
      expect(await getMigrationIds(db)).toEqual(
        expect.arrayContaining([
          '012_send_operations_method',
          '013_send_operations_method',
          '012_receive_operations',
          '013_receive_operations',
        ]),
      );
    },
  );

  itWithDatabase('backfills legacy proof units from keyset metadata', async (db) => {
    await ensureSchemaUpTo(db, '025_proof_unit');
    await db.run(
      `INSERT INTO coco_cashu_keysets
        (mintUrl, id, keypairs, active, feePpk, updatedAt, unit)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['https://mint.test', 'usd-keyset', '{}', 1, 0, 1, 'USD'],
    );
    await db.run(
      `INSERT INTO coco_cashu_proofs
        (mintUrl, id, unit, amount, secret, C, state, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['https://mint.test', 'usd-keyset', 'sat', '10', 'secret-usd', 'C-usd', 'ready', 1],
    );

    await ensureSchemaUpTo(db);

    const proof = await db.get<{ unit: string }>(
      'SELECT unit FROM coco_cashu_proofs WHERE mintUrl = ? AND secret = ?',
      ['https://mint.test', 'secret-usd'],
    );
    const indexes = await db.all<{ name: string }>('PRAGMA index_list(coco_cashu_proofs)');

    expect(proof?.unit).toBe('usd');
    expect(indexes.map((row) => row.name)).toContain('idx_coco_cashu_proofs_mint_unit_id_state');
  });

  itWithDatabase('keeps legacy proof units as sat when keyset metadata is missing', async (db) => {
    await ensureSchemaUpTo(db, '025_proof_unit');
    await db.run(
      `INSERT INTO coco_cashu_proofs
        (mintUrl, id, unit, amount, secret, C, state, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['https://mint.test', 'missing-keyset', 'sat', '10', 'secret-legacy', 'C-legacy', 'ready', 1],
    );

    await ensureSchemaUpTo(db);

    const proof = await db.get<{ unit: string }>(
      'SELECT unit FROM coco_cashu_proofs WHERE mintUrl = ? AND secret = ?',
      ['https://mint.test', 'secret-legacy'],
    );

    expect(proof?.unit).toBe('sat');
  });

  itWithDatabase('backfills legacy aliases for canonical databases', async (db) => {
    await ensureSchemaUpTo(db);

    expect(await getMigrationIds(db)).toEqual(
      expect.arrayContaining([
        '012_send_operations_method',
        '013_send_operations_method',
        '012_receive_operations',
        '013_receive_operations',
      ]),
    );
  });

  itWithDatabase('adds only missing send method columns for partial schemas', async (db) => {
    await ensureSchemaUpTo(db, '012_send_operations_method');
    await db.run(
      `ALTER TABLE coco_cashu_send_operations ADD COLUMN method TEXT NOT NULL DEFAULT 'default'`,
    );

    await ensureSchemaUpTo(db);

    expect(await getColumnNames(db, 'coco_cashu_send_operations')).toEqual(
      expect.arrayContaining(['method', 'methodDataJson']),
    );
  });

  itWithDatabase('migrates legacy amount columns to text', async (db) => {
    await ensureSchemaUpTo(db, '024_amount_columns_text');

    await db.run(
      `INSERT INTO coco_cashu_proofs
        (mintUrl, id, unit, amount, secret, C, state, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['https://mint.test', 'keyset-1', 'sat', 10, 'secret-amount', 'C-amount', 'ready', 1],
    );
    await db.run(
      `INSERT INTO coco_cashu_mint_quotes
        (mintUrl, quote, state, request, amount, unit, expiry, pubkey)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['https://mint.test', 'mint-quote-amount', 'UNPAID', 'lnbc1mint', 21, 'sat', 100, null],
    );
    await db.run(
      `INSERT INTO coco_cashu_melt_quotes
        (mintUrl, quote, state, request, amount, unit, expiry, fee_reserve, payment_preimage)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['https://mint.test', 'melt-quote-amount', 'UNPAID', 'lnbc1melt', 22, 'sat', 100, 3, null],
    );
    await db.run(
      `INSERT INTO coco_cashu_history
        (mintUrl, type, unit, amount, createdAt)
       VALUES (?, ?, ?, ?, ?)`,
      ['https://mint.test', 'send', 'sat', 23, 1],
    );
    await db.run(
      `INSERT INTO coco_cashu_send_operations
        (id, mintUrl, amount, state, createdAt, updatedAt, error, needsSwap, fee,
         inputAmount, inputProofSecretsJson, outputDataJson, method, methodDataJson, tokenJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'send-op-amount',
        'https://mint.test',
        24,
        'pending',
        1,
        2,
        null,
        0,
        1,
        25,
        '[]',
        null,
        'default',
        '{}',
        null,
      ],
    );
    await db.run(
      `INSERT INTO coco_cashu_melt_operations
        (id, mintUrl, state, createdAt, updatedAt, error, method, methodDataJson, quoteId,
         amount, fee_reserve, swap_fee, needsSwap, inputAmount, inputProofSecretsJson,
         changeOutputDataJson, swapOutputDataJson, changeAmount, effectiveFee,
         finalizedDataJson, unit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'melt-op-amount',
        'https://mint.test',
        'pending',
        1,
        2,
        null,
        'bolt11',
        '{}',
        'melt-op-quote-amount',
        26,
        4,
        1,
        0,
        27,
        '[]',
        null,
        null,
        2,
        3,
        null,
        'sat',
      ],
    );
    await db.run(
      `INSERT INTO coco_cashu_receive_operations
        (id, mintUrl, amount, state, createdAt, updatedAt, error, fee,
         inputProofsJson, outputDataJson, unit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['receive-op-amount', 'https://mint.test', 28, 'finalized', 1, 2, null, 1, '[]', null, 'sat'],
    );
    await db.run(
      `INSERT INTO coco_cashu_mint_operations
        (id, mintUrl, quoteId, state, createdAt, updatedAt, error, method, methodDataJson,
         amount, unit, request, expiry, pubkey, lastObservedRemoteState,
         lastObservedRemoteStateAt, terminalFailureJson, outputDataJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'mint-op-amount',
        'https://mint.test',
        'mint-op-quote-amount',
        'pending',
        1,
        2,
        null,
        'bolt11',
        '{}',
        29,
        'sat',
        'lnbc1mintop',
        100,
        null,
        'UNPAID',
        2_000,
        null,
        null,
      ],
    );

    await ensureSchemaUpTo(db);

    expect(await getColumnTypes(db, 'coco_cashu_proofs')).toMatchObject({ amount: 'TEXT' });
    expect(await getColumnTypes(db, 'coco_cashu_mint_quotes')).toMatchObject({ amount: 'TEXT' });
    expect(await getColumnTypes(db, 'coco_cashu_melt_quotes')).toMatchObject({
      amount: 'TEXT',
      fee_reserve: 'TEXT',
    });
    expect(await getColumnTypes(db, 'coco_cashu_send_operations')).toMatchObject({
      amount: 'TEXT',
      fee: 'TEXT',
      inputAmount: 'TEXT',
    });
    expect(await getColumnTypes(db, 'coco_cashu_melt_operations')).toMatchObject({
      amount: 'TEXT',
      fee_reserve: 'TEXT',
      swap_fee: 'TEXT',
      inputAmount: 'TEXT',
      changeAmount: 'TEXT',
      effectiveFee: 'TEXT',
    });
    expect(await getColumnTypes(db, 'coco_cashu_receive_operations')).toMatchObject({
      amount: 'TEXT',
      fee: 'TEXT',
    });
    expect(await getColumnTypes(db, 'coco_cashu_mint_operations')).toMatchObject({
      amount: 'TEXT',
    });

    const values = await db.get<{
      proofAmount: string;
      sendAmount: string;
      meltAmount: string;
      receiveAmount: string;
      mintAmount: string;
    }>(
      `SELECT
         (SELECT amount FROM coco_cashu_proofs WHERE secret = 'secret-amount') AS proofAmount,
         (SELECT amount FROM coco_cashu_send_operations WHERE id = 'send-op-amount') AS sendAmount,
         (SELECT amount FROM coco_cashu_melt_operations WHERE id = 'melt-op-amount') AS meltAmount,
         (SELECT amount FROM coco_cashu_receive_operations WHERE id = 'receive-op-amount') AS receiveAmount,
         (SELECT amount FROM coco_cashu_mint_operations WHERE id = 'mint-op-amount') AS mintAmount`,
    );

    expect(values).toEqual({
      proofAmount: '10',
      sendAmount: '24',
      meltAmount: '26',
      receiveAmount: '28',
      mintAmount: '29',
    });
  });

  itWithDatabase('creates indexes used by history projection queries', async (db) => {
    await ensureSchemaUpTo(db);

    expect(await getIndexNames(db, 'coco_cashu_send_operations')).toContain(
      'idx_coco_cashu_send_operations_createdAt',
    );
    expect(await getIndexNames(db, 'coco_cashu_melt_operations')).toContain(
      'idx_coco_cashu_melt_operations_createdAt',
    );
    expect(await getIndexNames(db, 'coco_cashu_mint_operations')).toContain(
      'idx_coco_cashu_mint_operations_createdAt',
    );
    expect(await getIndexNames(db, 'coco_cashu_receive_operations')).toContain(
      'idx_coco_cashu_receive_operations_createdAt',
    );
    expect(await getIndexNames(db, 'coco_cashu_history')).toEqual(
      expect.arrayContaining([
        'idx_coco_cashu_history_createdAt',
        'idx_coco_cashu_history_type_operation',
      ]),
    );
  });

  itWithDatabase(
    'backfills send operation tokens from matching legacy history rows',
    async (db) => {
      await ensureSchemaUpTo(db, '029_backfill_send_operation_tokens');
      await seedSendOperationWithLegacyToken(db);

      await ensureSchemaUpTo(db);

      const row = await db.get<{ tokenJson: string | null }>(
        `SELECT tokenJson FROM coco_cashu_send_operations WHERE id = ?`,
        ['send-op-token-backfill'],
      );
      expect(row?.tokenJson).toBe(JSON.stringify(LEGACY_SEND_TOKEN));

      const operation = await db.get<{ unit: string; tokenJson: string }>(
        `SELECT unit, tokenJson
       FROM coco_cashu_send_operations
       WHERE id = ?`,
        ['send-op-token-backfill'],
      );
      const token = JSON.parse(operation?.tokenJson ?? '{}') as typeof LEGACY_SEND_TOKEN;

      expect(operation?.unit).toBe('usd');
      expect(token).toEqual(LEGACY_SEND_TOKEN);
    },
  );

  itWithDatabase('backfills method-aware mint quotes from existing mint operations', async (db) => {
    await ensureSchemaUpTo(db, '030_method_aware_mint_quotes');

    await db.run(
      `INSERT INTO coco_cashu_mint_operations
        (id, mintUrl, quoteId, state, createdAt, updatedAt, error, method, methodDataJson,
         amount, unit, request, expiry, pubkey, lastObservedRemoteState, lastObservedRemoteStateAt,
         terminalFailureJson, outputDataJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'mint-op-finalized',
        'https://mint.test',
        'quote-finalized',
        'finalized',
        1,
        2,
        null,
        'bolt11',
        '{}',
        '21',
        'sat',
        'lnbc1finalized',
        1_730_000_000,
        null,
        'ISSUED',
        2_000,
        null,
        JSON.stringify({ keep: [], send: [] }),
      ],
    );

    await ensureSchemaUpTo(db);

    const row = await db.get<{
      method: string;
      quoteId: string;
      state: string;
      amount: string;
      reusable: number;
    }>(
      `SELECT method, quoteId, state, amount, reusable
       FROM coco_cashu_canonical_mint_quotes
       WHERE mintUrl = ? AND method = ? AND quoteId = ?`,
      ['https://mint.test', 'bolt11', 'quote-finalized'],
    );

    expect(row?.method).toBe('bolt11');
    expect(row?.quoteId).toBe('quote-finalized');
    expect(row?.state).toBe('ISSUED');
    expect(row?.amount).toBe('21');
    expect(row?.reusable).toBe(0);
  });

  itWithDatabase(
    'backfills method-aware melt quotes from legacy quotes and melt operations',
    async (db) => {
      await ensureSchemaUpTo(db, '031_method_aware_melt_quotes');

      await db.run(
        `INSERT INTO coco_cashu_melt_quotes
        (mintUrl, quote, state, request, amount, unit, expiry, fee_reserve, payment_preimage)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'https://mint.test',
          'legacy-melt-quote',
          'PENDING',
          'lnbc1legacy',
          '100',
          'sat',
          1_730_000_000,
          '2',
          null,
        ],
      );
      await db.run(
        `INSERT INTO coco_cashu_melt_operations
        (id, mintUrl, state, createdAt, updatedAt, error, method, methodDataJson, quoteId,
         amount, fee_reserve, unit, finalizedDataJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'melt-op-quote-backfill',
          'https://mint.test',
          'finalized',
          1,
          2,
          null,
          'bolt11',
          JSON.stringify({ invoice: 'lnbc1operation' }),
          'operation-melt-quote',
          '150',
          '3',
          'sat',
          JSON.stringify({ preimage: 'preimage-1' }),
        ],
      );

      await ensureSchemaUpTo(db);

      const rows = await db.all<{
        method: string;
        quoteId: string;
        state: string;
        request: string;
        amount: string;
        fee_reserve: string | null;
        payment_preimage: string | null;
      }>(
        `SELECT method, quoteId, state, request, amount, fee_reserve, payment_preimage
       FROM coco_cashu_melt_quotes
       WHERE mintUrl = ?
       ORDER BY quoteId ASC`,
        ['https://mint.test'],
      );

      expect(rows).toEqual([
        {
          method: 'bolt11',
          quoteId: 'legacy-melt-quote',
          state: 'PENDING',
          request: 'lnbc1legacy',
          amount: '100',
          fee_reserve: '2',
          payment_preimage: null,
        },
        {
          method: 'bolt11',
          quoteId: 'operation-melt-quote',
          state: 'PAID',
          request: 'lnbc1operation',
          amount: '150',
          fee_reserve: '3',
          payment_preimage: 'preimage-1',
        },
      ]);
    },
  );

  itWithDatabase('projects mint history remote state from canonical mint quotes', async (db) => {
    await ensureSchemaUpTo(db);

    await db.run(
      `INSERT INTO coco_cashu_mint_operations
        (id, mintUrl, quoteId, state, createdAt, updatedAt, error, method, methodDataJson,
         amount, unit, request, expiry, pubkey, lastObservedRemoteState, lastObservedRemoteStateAt,
         terminalFailureJson, outputDataJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'mint-op-remote-state',
        'https://mint.test',
        'quote-remote-state',
        'pending',
        1,
        2,
        null,
        'bolt11',
        '{}',
        '21',
        'sat',
        'lnbc1remote',
        1_730_000_000,
        null,
        'UNPAID',
        2_000,
        null,
        JSON.stringify({ keep: [], send: [] }),
      ],
    );
    await db.run(
      `INSERT INTO coco_cashu_canonical_mint_quotes
        (mintUrl, method, quoteId, state, request, amount, unit, quoteDataJson,
         lastObservedRemoteState, lastObservedRemoteStateAt, reusable, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'https://mint.test',
        'bolt11',
        'quote-remote-state',
        'PAID',
        'lnbc1remote',
        '21',
        'sat',
        JSON.stringify({ amount: '21' }),
        'PAID',
        3_000,
        0,
        1,
        2,
      ],
    );

    const projectionRow = await db.get<{
      operationId: string;
      quoteId: string;
      remoteState: string;
    }>(
      `SELECT
         op.id AS operationId,
         op.quoteId,
         q.lastObservedRemoteState AS remoteState
       FROM coco_cashu_mint_operations op
       LEFT JOIN coco_cashu_canonical_mint_quotes q
         ON q.mintUrl = op.mintUrl
        AND q.method = op.method
        AND q.quoteId = op.quoteId
       WHERE op.id = ?`,
      ['mint-op-remote-state'],
    );

    expect(projectionRow).toEqual({
      operationId: 'mint-op-remote-state',
      quoteId: 'quote-remote-state',
      remoteState: 'PAID',
    });
  });

  itWithDatabase('removes legacy mint operations without quote IDs', async (db) => {
    await ensureSchemaUpTo(db, '034_clean_unquoted_mint_operations');

    await db.run(
      `INSERT INTO coco_cashu_mint_operations
        (id, mintUrl, quoteId, state, createdAt, updatedAt, method, methodDataJson, amount, unit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['mint-op-quoted', 'https://mint.test', 'quote-1', 'init', 1, 2, 'bolt11', '{}', '21', 'sat'],
    );
    await db.run(
      `INSERT INTO coco_cashu_mint_operations
        (id, mintUrl, quoteId, state, createdAt, updatedAt, method, methodDataJson, amount, unit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['mint-op-unquoted', 'https://mint.test', null, 'init', 1, 2, 'bolt11', '{}', '21', 'sat'],
    );

    await ensureSchemaUpTo(db);

    const rows = await db.all<{ id: string }>(
      'SELECT id FROM coco_cashu_mint_operations ORDER BY id ASC',
    );

    expect(rows).toEqual([{ id: 'mint-op-quoted' }]);
  });

  itWithDatabase(
    'preserves quote-bound melt operation uniqueness after duplicate quote migration',
    async (db) => {
      await ensureSchemaUpTo(db);

      const indexes = await db.all<{ name: string; unique: number; partial: number }>(
        'PRAGMA index_list(coco_cashu_melt_operations)',
      );
      expect(indexes).toContainEqual(
        expect.objectContaining({
          name: 'ux_coco_cashu_melt_operations_mint_quote',
          unique: 1,
          partial: 1,
        }),
      );

      await insertMeltOperationRow(db, 'melt-op-1', 'shared-melt-quote');

      await expectUniqueViolation(async () => {
        await insertMeltOperationRow(db, 'melt-op-2', 'shared-melt-quote');
      });
    },
  );

  itWithDatabase(
    'enforces quote identity uniqueness across canonical quote methods',
    async (db) => {
      await ensureSchemaUpTo(db);

      await db.run(
        `INSERT INTO coco_cashu_canonical_mint_quotes
        (mintUrl, method, quoteId, state, request, amount, unit, quoteDataJson,
         lastObservedRemoteState, lastObservedRemoteStateAt, reusable, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'https://mint.test',
          'bolt11',
          'shared-mint-quote',
          'UNPAID',
          'lnbc1mint',
          '21',
          'sat',
          '{}',
          'UNPAID',
          1,
          0,
          1,
          1,
        ],
      );
      await expectUniqueViolation(async () => {
        await db.run(
          `INSERT INTO coco_cashu_canonical_mint_quotes
          (mintUrl, method, quoteId, state, request, amount, unit, quoteDataJson,
           lastObservedRemoteState, lastObservedRemoteStateAt, reusable, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            'https://mint.test',
            'custom',
            'shared-mint-quote',
            'UNPAID',
            'custom-mint-request',
            '21',
            'sat',
            '{}',
            'UNPAID',
            1,
            0,
            1,
            1,
          ],
        );
      });

      await db.run(
        `INSERT INTO coco_cashu_melt_quotes
        (mintUrl, method, quoteId, state, request, amount, unit, expiry, fee_reserve,
         payment_preimage, fee_options_json, outpoint, changeJson, lastObservedRemoteState,
         lastObservedRemoteStateAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'https://mint.test',
          'bolt11',
          'shared-melt-quote',
          'UNPAID',
          'lnbc1melt',
          '21',
          'sat',
          1_730_000_000,
          '1',
          null,
          null,
          null,
          null,
          'UNPAID',
          1,
          1,
          1,
        ],
      );
      await expectUniqueViolation(async () => {
        await db.run(
          `INSERT INTO coco_cashu_melt_quotes
          (mintUrl, method, quoteId, state, request, amount, unit, expiry, fee_reserve,
           payment_preimage, fee_options_json, outpoint, changeJson, lastObservedRemoteState,
           lastObservedRemoteStateAt, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            'https://mint.test',
            'custom',
            'shared-melt-quote',
            'UNPAID',
            'custom-melt-request',
            '21',
            'sat',
            1_730_000_000,
            '1',
            null,
            null,
            null,
            null,
            'UNPAID',
            1,
            1,
            1,
          ],
        );
      });
    },
  );

  itWithDatabase(
    'adds optional keyset expiry without losing existing keys or metadata',
    async (db) => {
      await ensureSchemaUpTo(db, '046_keyset_final_expiry');
      const mintUrl = 'https://mint.test';
      const keys = { '1': '02aa' };
      await db.run(
        `INSERT INTO coco_cashu_keysets (mintUrl, id, unit, keypairs, active, feePpk, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [mintUrl, 'existing-keyset', 'sat', JSON.stringify(keys), 1, 2, 123],
      );

      await ensureSchemaUpTo(db);
      await ensureSchemaUpTo(db);

      const repositories = new SqlStorageRepositories({ database: db });
      const stored = await repositories.keysetRepository.getKeysetById(mintUrl, 'existing-keyset');
      expect(stored).toEqual({
        mintUrl,
        id: 'existing-keyset',
        unit: 'sat',
        keypairs: keys,
        active: true,
        feePpk: 2,
        finalExpiry: undefined,
        updatedAt: 123,
      });
      await repositories.keysetRepository.updateKeyset({ ...stored!, finalExpiry: 2059210353 });
      expect(
        (await repositories.keysetRepository.getKeysetById(mintUrl, 'existing-keyset'))
          ?.finalExpiry,
      ).toBe(2059210353);
    },
  );
});

describe('Batch Mint migration', () => {
  itWithDatabase(
    'adds indexed Batch Mint tables and keeps existing Mint Operations',
    async (db) => {
      await ensureSchemaUpTo(db, '045_batch_mint_operations');
      const mintOperationColumns = await getColumnNames(db, 'coco_cashu_mint_operations');
      const mintOperationIndexes = await getIndexNames(db, 'coco_cashu_mint_operations');
      await db.run(
        `INSERT INTO coco_cashu_mint_operations
        (id, mintUrl, quoteId, state, createdAt, updatedAt, method, methodDataJson, amount, unit,
         request, outputDataJson)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'existing-mint-op',
          'https://mint.test',
          'existing-quote',
          'finalized',
          1,
          1,
          'bolt11',
          '{}',
          '10',
          'sat',
          'lnbc-existing',
          JSON.stringify({ keep: [], send: [] }),
        ],
      );

      await ensureSchemaUpTo(db);

      expect(await getColumnNames(db, 'coco_cashu_mint_operations')).toEqual(mintOperationColumns);
      expect(await getIndexNames(db, 'coco_cashu_mint_operations')).toEqual(mintOperationIndexes);
      expect(await getColumnNames(db, 'coco_cashu_batch_mint_members')).toEqual([
        'operationId',
        'ordinal',
        'mintUrl',
        'quoteId',
        'amount',
        'request',
        'pubkey',
      ]);
      expect(await getIndexNames(db, 'coco_cashu_batch_mint_members')).toEqual(
        expect.arrayContaining(['idx_coco_cashu_batch_mint_members_quote']),
      );
      const repositories = new SqlStorageRepositories({ database: db });
      const existing = await repositories.mintOperationRepository.getById('existing-mint-op');
      expect(existing?.state).toBe('finalized');
      expect(await repositories.batchMint.operationRepository.listInFlight()).toEqual([]);
      expect(
        await repositories.batchMint.operationRepository.listByQuote({
          mintUrl: 'https://mint.test',
          quoteId: 'existing-quote',
        }),
      ).toEqual([]);
    },
  );
});

describe('pending proof migration', () => {
  it('preserves historical proof material, ownership, counters and indexes', async () => {
    const database = new Database(':memory:');
    const db = createBunSqlDatabase(database);
    try {
      await ensureSchemaUpTo(db, '043_pending_proofs');
      await db.run(
        `INSERT INTO coco_cashu_proofs
        (mintUrl, id, unit, amount, secret, C, dleqJson, witnessJson, state, createdAt, usedByOperationId, createdByOperationId)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'https://mint.test',
          'old',
          'usd',
          '9007199254740993',
          'secret',
          'C',
          '{"e":"e","s":"s","r":"r"}',
          '"witness"',
          'inflight',
          123,
          'send',
          'mint',
        ],
      );
      const repositories = new SqlStorageRepositories({ database: db });
      await repositories.counterRepository.setCounter('https://mint.test', 'old', 47);
      const before = await db.all('SELECT * FROM coco_cashu_proofs');
      const indices = await db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'coco_cashu_proofs' ORDER BY name",
      );
      await ensureSchemaUpTo(db);
      expect(await db.all('SELECT * FROM coco_cashu_proofs')).toEqual(before);
      expect(
        (await repositories.counterRepository.getCounter('https://mint.test', 'old'))?.counter,
      ).toBe(47);
      expect(
        await db.all(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'coco_cashu_proofs' ORDER BY name",
        ),
      ).toEqual(indices);
      await db.run("UPDATE coco_cashu_proofs SET state = 'pending'");
      expect((await db.get<{ state: string }>('SELECT state FROM coco_cashu_proofs'))?.state).toBe(
        'pending',
      );
    } finally {
      database.close();
    }
  });
});

describe('Receive revision migration', () => {
  for (const oldMigration of [
    undefined,
    '040_receive_operation_revision',
    '041_receive_operation_revision',
    '042_receive_operation_revision',
  ]) {
    it(`preserves legacy requests and existing revisions from ${oldMigration ?? 'no revision column'}`, async () => {
      const database = new Database(':memory:');
      const db = createBunSqlDatabase(database);
      try {
        await ensureSchemaUpTo(db, '044_receive_operation_revision');
        if (oldMigration) {
          await db.exec(
            'ALTER TABLE coco_cashu_receive_operations ADD COLUMN revision INTEGER NOT NULL DEFAULT 0',
          );
          await db.run('INSERT INTO coco_cashu_migrations (id, appliedAt) VALUES (?, 1)', [
            oldMigration,
          ]);
        }
        const inputProofs = JSON.stringify([
          {
            id: 'keys',
            amount: '3',
            secret: 'signed-secret',
            C: 'C',
            witness: '{"signatures":["saved"]}',
          },
        ]);
        const outputs = JSON.stringify({
          keep: [{ secret: 'saved-output', blindingFactor: '42' }],
          send: [],
        });
        const source = JSON.stringify({
          type: 'payment-request',
          requestOperationId: 'parent',
          attemptId: 'attempt',
          transport: 'inband',
        });
        await db.run(
          `INSERT INTO coco_cashu_receive_operations (id, mintUrl, unit, amount, state, createdAt, updatedAt, fee, inputProofsJson, outputDataJson, sourceJson${oldMigration ? ', revision' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${oldMigration ? ', 7' : ''})`,
          [
            'receive',
            'https://mint.test',
            'sat',
            '3',
            'executing',
            1,
            1,
            '0',
            inputProofs,
            outputs,
            source,
          ],
        );
        await ensureSchemaUpTo(db);
        const row = await db.get<{
          revision: number;
          inputProofsJson: string;
          outputDataJson: string;
          sourceJson: string;
        }>('SELECT * FROM coco_cashu_receive_operations WHERE id = ?', ['receive']);
        expect(row!.revision).toBe(oldMigration ? 7 : 0);
        expect(row!.inputProofsJson).toBe(inputProofs);
        expect(row!.outputDataJson).toBe(outputs);
        expect(row!.sourceJson).toBe(source);
        await ensureSchemaUpTo(db);
        expect(
          (
            await db.get<{ revision: number }>(
              'SELECT revision FROM coco_cashu_receive_operations WHERE id = ?',
              ['receive'],
            )
          )?.revision,
        ).toBe(oldMigration ? 7 : 0);
      } finally {
        database.close();
      }
    });
  }
});

describe('047_canonicalize_mint_urls migration', () => {
  itWithDatabase(
    'canonicalizes non-colliding mint URLs across all tables and embedded JSON while preserving interior slashes',
    async (db) => {
      await ensureSchemaUpTo(db, '047_canonicalize_mint_urls');

      const rawMint = 'https://MINT.EXAMPLE.COM:443///';
      const canonicalMint = 'https://mint.example.com';
      const rawInterior = 'https://mint.other.com//v1///';
      const canonicalInterior = 'https://mint.other.com//v1';

      await db.run(
        `INSERT INTO coco_cashu_mints (mintUrl, name, mintInfo, createdAt, updatedAt, trusted)
         VALUES (?, 'Mint A', '{}', 100, 200, 1)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_keysets (mintUrl, id, keypairs, active, feePpk, updatedAt, unit, finalExpiry)
         VALUES (?, 'ks1', '{"1":"02aa"}', 1, 0, 200, 'sat', NULL)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_counters (mintUrl, keysetId, counter) VALUES (?, 'ks1', 5)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_auth_sessions (mintUrl, accessToken, refreshToken, expiresAt, scope, batPoolJson)
         VALUES (?, 'tok', 'ref', 500, 'mint', NULL)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_proofs (mintUrl, id, unit, amount, secret, C, state, createdAt)
         VALUES (?, 'ks1', 'sat', '8', 'sec-1', '02c1', 'ready', 100)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_mint_quotes (mintUrl, quote, state, request, amount, unit, expiry, pubkey)
         VALUES (?, 'lq-1', 'UNPAID', 'lnbc1', '10', 'sat', 999, NULL)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_canonical_mint_quotes (
           mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey,
           quoteDataJson, amountPaid, amountIssued, reusable, createdAt, updatedAt
         ) VALUES (?, 'bolt11', 'mq-1', 'PAID', 'lnbc2', '20', 'sat', 999, NULL, '{}', '20', '0', 0, 100, 200)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_melt_quotes (
           mintUrl, method, quoteId, state, request, amount, unit, expiry, fee_reserve, createdAt, updatedAt
         ) VALUES (?, 'bolt11', 'mlq-1', 'UNPAID', 'lnbc3', '15', 'sat', 999, '1', 100, 200)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_send_operations (
           id, mintUrl, amount, unit, state, createdAt, updatedAt, method, methodDataJson, tokenJson
         ) VALUES ('send-1', ?, '8', 'sat', 'pending', 100, 200, 'default', '{}', ?)`,
        [rawMint, JSON.stringify({ mint: `${rawMint}`, proofs: [], unit: 'sat' })],
      );
      await db.run(
        `INSERT INTO coco_cashu_receive_operations (
           id, mintUrl, amount, state, createdAt, updatedAt, inputProofsJson, unit
         ) VALUES ('recv-1', ?, '8', 'init', 100, 200, '[]', 'sat')`,
        [rawInterior],
      );
      await db.run(
        `INSERT INTO coco_cashu_melt_operations (
           id, mintUrl, state, createdAt, updatedAt, method, methodDataJson, quoteId, unit
         ) VALUES ('melt-1', ?, 'init', 100, 200, 'bolt11', '{}', 'mlq-1', 'sat')`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_mint_operations (
           id, mintUrl, quoteId, state, createdAt, updatedAt, method, methodDataJson
         ) VALUES ('mint-op-1', ?, 'mq-1', 'pending', 100, 200, 'bolt11', '{}')`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_batch_mint_operations (
           id, mintUrl, method, unit, state, createdAt, updatedAt, outputDataJson
         ) VALUES ('batch-1', ?, 'bolt11', 'sat', 'executing', 100, 200, '{}')`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_batch_mint_members (
           operationId, ordinal, mintUrl, quoteId, amount, request
         ) VALUES ('batch-1', 0, ?, 'mq-1', '20', 'lnbc2')`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_mint_swap_operations (
           id, state, revision, createdAt, updatedAt,
           sourceQuoteMintUrl, sourceQuoteMethod, sourceQuoteId,
           destinationQuoteMintUrl, destinationQuoteMethod, destinationQuoteId,
           sourceOperationId, destinationOperationId, recordJson
         ) VALUES (
           'swap-1', 'preparing', 0, 100, 200,
           ?, 'bolt11', 'mlq-1',
           ?, 'bolt11', 'mq-dest',
           'melt-1', 'mint-op-2', ?
         )`,
        [
          rawMint,
          rawInterior,
          JSON.stringify({
            id: 'swap-1',
            sourceMintUrl: rawMint,
            destinationMintUrl: rawInterior,
            sourceQuote: { mintUrl: rawMint, method: 'bolt11', quoteId: 'mlq-1' },
            destinationQuote: { mintUrl: rawInterior, method: 'bolt11', quoteId: 'mq-dest' },
          }),
        ],
      );
      await db.run(
        `INSERT INTO coco_cashu_payment_request_receive_operations (
           id, encodedRequest, state, transport, amount, unit, mintsJson, singleUse, createdAt, updatedAt
         ) VALUES ('pr-1', 'creqA...', 'active', 'inband', '10', 'sat', ?, 1, 100, 200)`,
        [JSON.stringify([rawMint, `${canonicalMint}/`, rawInterior])],
      );
      await db.run(
        `INSERT INTO coco_cashu_payment_request_receive_attempts (
           id, requestOperationId, transport, payloadHash, mintUrl, unit, grossAmount, state, createdAt, updatedAt
         ) VALUES ('att-1', 'pr-1', 'inband', 'hash-1', ?, 'sat', '10', 'received', 100, 200)`,
        [rawMint],
      );
      await db.run(
        `INSERT INTO coco_cashu_history (
           mintUrl, type, unit, amount, createdAt, state, tokenJson, operationId
         ) VALUES (?, 'send', 'sat', '8', 1000, 'pending', ?, 'send-1')`,
        [rawMint, JSON.stringify({ mint: rawMint, proofs: [], unit: 'sat' })],
      );

      await ensureSchemaUpTo(db);

      expect(
        await db.get<{ mintUrl: string; updatedAt: number }>('SELECT mintUrl, updatedAt FROM coco_cashu_mints'),
      ).toEqual({ mintUrl: canonicalMint, updatedAt: 200 });
      expect(await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_keysets')).toEqual({
        mintUrl: canonicalMint,
      });
      expect(await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_counters')).toEqual({
        mintUrl: canonicalMint,
      });
      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_auth_sessions'),
      ).toEqual({ mintUrl: canonicalMint });
      expect(await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_proofs')).toEqual({
        mintUrl: canonicalMint,
      });
      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_mint_quotes'),
      ).toEqual({ mintUrl: canonicalMint });
      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_canonical_mint_quotes'),
      ).toEqual({ mintUrl: canonicalMint });
      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_melt_quotes'),
      ).toEqual({ mintUrl: canonicalMint });

      const sendOp = await db.get<{ mintUrl: string; tokenJson: string }>(
        'SELECT mintUrl, tokenJson FROM coco_cashu_send_operations WHERE id = ?',
        ['send-1'],
      );
      expect(sendOp?.mintUrl).toBe(canonicalMint);
      expect(JSON.parse(sendOp!.tokenJson).mint).toBe(canonicalMint);

      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_receive_operations'),
      ).toEqual({ mintUrl: canonicalInterior });
      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_melt_operations'),
      ).toEqual({ mintUrl: canonicalMint });
      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_mint_operations'),
      ).toEqual({ mintUrl: canonicalMint });
      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_batch_mint_operations'),
      ).toEqual({ mintUrl: canonicalMint });
      expect(
        await db.get<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_batch_mint_members'),
      ).toEqual({ mintUrl: canonicalMint });

      const swap = await db.get<{
        sourceQuoteMintUrl: string;
        destinationQuoteMintUrl: string;
        recordJson: string;
      }>(
        'SELECT sourceQuoteMintUrl, destinationQuoteMintUrl, recordJson FROM coco_cashu_mint_swap_operations WHERE id = ?',
        ['swap-1'],
      );
      expect(swap?.sourceQuoteMintUrl).toBe(canonicalMint);
      expect(swap?.destinationQuoteMintUrl).toBe(canonicalInterior);
      expect(JSON.parse(swap!.recordJson)).toMatchObject({
        sourceMintUrl: canonicalMint,
        destinationMintUrl: canonicalInterior,
        sourceQuote: { mintUrl: canonicalMint },
        destinationQuote: { mintUrl: canonicalInterior },
      });

      const prOp = await db.get<{ mintsJson: string }>(
        'SELECT mintsJson FROM coco_cashu_payment_request_receive_operations WHERE id = ?',
        ['pr-1'],
      );
      expect(JSON.parse(prOp!.mintsJson)).toEqual([canonicalMint, canonicalInterior]);

      expect(
        await db.get<{ mintUrl: string }>(
          'SELECT mintUrl FROM coco_cashu_payment_request_receive_attempts',
        ),
      ).toEqual({ mintUrl: canonicalMint });

      const hist = await db.get<{ mintUrl: string; tokenJson: string }>(
        'SELECT mintUrl, tokenJson FROM coco_cashu_history',
      );
      expect(hist?.mintUrl).toBe(canonicalMint);
      expect(JSON.parse(hist!.tokenJson).mint).toBe(canonicalMint);
    },
  );

  itWithDatabase(
    'auto-reconciles easy collisions (trust=untrusted wins, updatedAt=0, MAX counters, ready/spent proofs, dominated quotes)',
    async (db) => {
      await ensureSchemaUpTo(db, '047_canonicalize_mint_urls');

      const canonical = 'https://mint.example.com';
      const variant = 'https://mint.example.com/';

      // Mints: trusted=1 vs trusted=0 -> trusted=0, updatedAt=0, createdAt=min
      await db.run(
        `INSERT INTO coco_cashu_mints (mintUrl, name, mintInfo, createdAt, updatedAt, trusted)
         VALUES (?, 'Old Mint', '{"v":1}', 100, 200, 1),
                (?, 'Fresh Mint', '{"v":2}', 150, 500, 0)`,
        [canonical, variant],
      );
      // Keysets: compatible keypairs, empty backfill
      await db.run(
        `INSERT INTO coco_cashu_keysets (mintUrl, id, keypairs, active, feePpk, updatedAt, unit)
         VALUES (?, 'ks1', '{"1":"02aa"}', 0, 100, 100, 'sat'),
                (?, 'ks1', '{}', 1, 0, 300, 'SAT')`,
        [canonical, variant],
      );
      // Counters: MAX(counter)
      await db.run(
        `INSERT INTO coco_cashu_counters (mintUrl, keysetId, counter)
         VALUES (?, 'ks1', 9), (?, 'ks1', 27)`,
        [canonical, variant],
      );
      // Auth sessions: latest expiresAt + BAT pool union
      await db.run(
        `INSERT INTO coco_cashu_auth_sessions (mintUrl, accessToken, refreshToken, expiresAt, scope, batPoolJson)
         VALUES (?, 'old', NULL, 100, 's1', ?),
                (?, 'new', 'ref', 400, 's2', ?)`,
        [
          canonical,
          JSON.stringify([{ id: 'k', amount: '1', secret: 'b1', C: 'c1' }]),
          variant,
          JSON.stringify([
            { id: 'k', amount: '1', secret: 'b1', C: 'c1' },
            { id: 'k', amount: '1', secret: 'b2', C: 'c2' },
          ]),
        ],
      );
      // Proofs: one disjoint, one ready vs spent (unowned) -> spent
      await db.run(
        `INSERT INTO coco_cashu_proofs (mintUrl, id, unit, amount, secret, C, dleqJson, state, createdAt)
         VALUES (?, 'ks1', 'sat', '4', 'sec-disjoint', '02d', NULL, 'ready', 100),
                (?, 'ks1', 'sat', '8', 'sec-overlap', '02o', '{"e":"1"}', 'ready', 90),
                (?, 'ks1', 'sat', '8', 'sec-overlap', '02o', NULL, 'spent', 120)`,
        [variant, variant, canonical],
      );
      // Canonical mint quotes: monotonic dominance
      await db.run(
        `INSERT INTO coco_cashu_canonical_mint_quotes (
           mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey,
           quoteDataJson, amountPaid, amountIssued, reusable, createdAt, updatedAt
         ) VALUES
           (?, 'bolt11', 'q1', 'UNPAID', 'lnbc1', '100', 'sat', 900, NULL, '{}', '0', '0', 0, 10, 20),
           (?, 'bolt11', 'q1', 'ISSUED', 'lnbc1', '100', 'sat', 900, NULL, '{}', '100', '100', 0, 15, 50)`,
        [variant, canonical],
      );
      // Melt quotes: terminal PAID dominates PENDING
      await db.run(
        `INSERT INTO coco_cashu_melt_quotes (
           mintUrl, method, quoteId, state, request, amount, unit, expiry, fee_reserve,
           payment_preimage, createdAt, updatedAt
         ) VALUES
           (?, 'bolt11', 'mq1', 'PENDING', 'lnbc2', '50', 'sat', 900, '2', NULL, 10, 20),
           (?, 'bolt11', 'mq1', 'PAID', 'lnbc2', '50', 'sat', 900, '2', 'preimage-1', 15, 60)`,
        [variant, canonical],
      );
      // Send history exact duplicate
      await db.run(
        `INSERT INTO coco_cashu_history (mintUrl, type, unit, amount, createdAt, state, tokenJson, operationId)
         VALUES (?, 'send', 'sat', '4', 1000, 'finalized', ?, 'send-dup'),
                (?, 'send', 'sat', '4', 1000, 'finalized', ?, 'send-dup')`,
        [
          canonical,
          JSON.stringify({ mint: canonical, proofs: [] }),
          variant,
          JSON.stringify({ mint: variant, proofs: [] }),
        ],
      );

      await ensureSchemaUpTo(db);

      expect(
        await db.all('SELECT mintUrl, name, trusted, createdAt, updatedAt FROM coco_cashu_mints'),
      ).toEqual([
        { mintUrl: canonical, name: 'Fresh Mint', trusted: 0, createdAt: 100, updatedAt: 0 },
      ]);
      expect(
        await db.all('SELECT mintUrl, id, keypairs, active, feePpk, unit FROM coco_cashu_keysets'),
      ).toEqual([
        {
          mintUrl: canonical,
          id: 'ks1',
          keypairs: '{"1":"02aa"}',
          active: 1,
          feePpk: 0,
          unit: 'sat',
        },
      ]);
      expect(await db.all('SELECT * FROM coco_cashu_counters')).toEqual([
        { mintUrl: canonical, keysetId: 'ks1', counter: 27 },
      ]);
      const auth = await db.get<{ accessToken: string; batPoolJson: string }>(
        'SELECT accessToken, batPoolJson FROM coco_cashu_auth_sessions WHERE mintUrl = ?',
        [canonical],
      );
      expect(auth?.accessToken).toBe('new');
      expect(JSON.parse(auth!.batPoolJson)).toHaveLength(2);

      const proofs = await db.all<{ secret: string; state: string; dleqJson: string | null }>(
        'SELECT secret, state, dleqJson FROM coco_cashu_proofs ORDER BY secret ASC',
      );
      expect(proofs).toEqual([
        { secret: 'sec-disjoint', state: 'ready', dleqJson: null },
        { secret: 'sec-overlap', state: 'spent', dleqJson: '{"e":"1"}' },
      ]);

      expect(
        await db.all(
          'SELECT mintUrl, quoteId, state, amountPaid, amountIssued, createdAt, updatedAt FROM coco_cashu_canonical_mint_quotes',
        ),
      ).toEqual([
        {
          mintUrl: canonical,
          quoteId: 'q1',
          state: 'ISSUED',
          amountPaid: '100',
          amountIssued: '100',
          createdAt: 10,
          updatedAt: 50,
        },
      ]);

      expect(
        await db.all(
          'SELECT mintUrl, quoteId, state, payment_preimage, createdAt, updatedAt FROM coco_cashu_melt_quotes',
        ),
      ).toEqual([
        {
          mintUrl: canonical,
          quoteId: 'mq1',
          state: 'PAID',
          payment_preimage: 'preimage-1',
          createdAt: 10,
          updatedAt: 60,
        },
      ]);

      expect(await db.all('SELECT mintUrl, operationId FROM coco_cashu_history')).toEqual([
        { mintUrl: canonical, operationId: 'send-dup' },
      ]);
    },
  );

  itWithDatabase(
    'aborts atomically with MintUrlMigrationConflictError on tricky collisions without leaking secrets',
    async (db) => {
      await ensureSchemaUpTo(db, '047_canonicalize_mint_urls');

      const canonical = 'https://mint.example.com';
      const variant = 'https://mint.example.com///';
      const rawSecret = 'do-not-leak-this-secret';

      // An easy mint collision that must NOT be persisted if any tricky conflict exists
      await db.run(
        `INSERT INTO coco_cashu_mints (mintUrl, name, mintInfo, createdAt, updatedAt, trusted)
         VALUES (?, 'A', '{}', 100, 200, 1), (?, 'B', '{}', 100, 300, 1)`,
        [canonical, variant],
      );
      // Tricky 1: Proof inflight vs ready
      await db.run(
        `INSERT INTO coco_cashu_proofs (mintUrl, id, unit, amount, secret, C, state, createdAt)
         VALUES (?, 'ks1', 'sat', '32', ?, '02c', 'inflight', 100),
                (?, 'ks1', 'sat', '32', ?, '02c', 'ready', 100)`,
        [canonical, rawSecret, variant, rawSecret],
      );
      // Tricky 2: Keyset keypairs conflict (NUT-02)
      await db.run(
        `INSERT INTO coco_cashu_keysets (mintUrl, id, keypairs, active, feePpk, updatedAt, unit)
         VALUES (?, 'ks1', '{"1":"02aaa"}', 1, 0, 100, 'sat'),
                (?, 'ks1', '{"1":"02bbb"}', 1, 0, 200, 'sat')`,
        [canonical, variant],
      );
      // Tricky 3: Melt quote PENDING vs UNPAID
      await db.run(
        `INSERT INTO coco_cashu_melt_quotes (
           mintUrl, method, quoteId, state, request, amount, unit, expiry, fee_reserve, createdAt, updatedAt
         ) VALUES
           (?, 'bolt11', 'mq-tricky', 'PENDING', 'lnbc', '10', 'sat', 900, '1', 10, 20),
           (?, 'bolt11', 'mq-tricky', 'UNPAID', 'lnbc', '10', 'sat', 900, '1', 10, 30)`,
        [canonical, variant],
      );
      // Tricky 4: Duplicate melt operations for same quote
      await db.run(
        `INSERT INTO coco_cashu_melt_operations (
           id, mintUrl, state, createdAt, updatedAt, method, methodDataJson, quoteId, unit
         ) VALUES
           ('melt-a', ?, 'pending', 10, 20, 'bolt11', '{}', 'mq-tricky', 'sat'),
           ('melt-b', ?, 'init', 10, 20, 'bolt11', '{}', 'mq-tricky', 'sat')`,
        [canonical, variant],
      );

      let caught: unknown;
      try {
        await ensureSchemaUpTo(db);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(MintUrlMigrationConflictError);
      const conflictError = caught as MintUrlMigrationConflictError;
      expect(conflictError.message).not.toContain(rawSecret);
      expect(conflictError.conflicts.map((c) => c.table).sort()).toEqual([
        'coco_cashu_keysets',
        'coco_cashu_melt_operations',
        'coco_cashu_melt_quotes',
        'coco_cashu_proofs',
      ]);

      // Transaction rolled back: easy mint collision was NOT applied and 047 is NOT recorded
      const mintUrls = (
        await db.all<{ mintUrl: string }>('SELECT mintUrl FROM coco_cashu_mints ORDER BY mintUrl')
      ).map((r) => r.mintUrl);
      expect(mintUrls).toEqual([canonical, variant]);

      const appliedIds = await getMigrationIds(db);
      expect(appliedIds).not.toContain('047_canonicalize_mint_urls');
    },
  );
});
