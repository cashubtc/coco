import { Amount } from '@cashu/cashu-ts';
import {
  createBatchMintFixtures,
  createDummyAuthSession,
  createDummyKeyset,
  createDummyMeltOperation,
  createDummyMeltQuote,
  createDummyMint,
  createDummyMintOperation,
  createDummyMintQuote,
  createDummyPaymentRequestReceiveAttempt,
  createDummyPaymentRequestReceiveOperation,
  createDummyProof,
  createDummyReceiveOperation,
  createMintSwapFixtures,
} from '@cashu/coco-adapter-tests';
import { RepositoryTransactionConflictError } from '@cashu/coco-core/adapter';
import { beforeAll, expect, it } from 'bun:test';
import {
  PostgresStorage,
  WALLET_TABLES,
  type PostgresRepositories,
  type PostgresTransaction,
} from '../index.ts';
import { quoteIdent } from '../scope.ts';
import { useSchema, type Driver } from './harness.ts';

const { mintUrl } = createDummyMint();
const keysetId = createDummyKeyset().id;
const publicKeyHex = '02' + 'ab'.repeat(32);

export function runWalletIsolation(driver: Driver) {
  const role = 'coco-runtime-' + crypto.randomUUID();
  const suite = useSchema(driver, role);
  const { schema, guc } = suite;
  const namespace = quoteIdent(schema);
  const counters = `${namespace}.coco_cashu_counters`;
  let storage: PostgresStorage;

  beforeAll(() => {
    storage = new PostgresStorage({ database: suite.database, schema, guc, migrations: 'verify' });
  });

  // Exercise the policies directly without the repositories' explicit wallet predicates.
  function scoped<T>(walletId: string, work: (tx: PostgresTransaction) => Promise<T>) {
    return suite.database.transaction(async (tx) => {
      await tx.query('SELECT set_config($1, $2, true)', [guc, walletId]);
      return work(tx);
    });
  }

  const selectAll =
    WALLET_TABLES.map(
      (table) =>
        `SELECT '${table}' AS name, wallet_id, row_to_json(t)::text AS data FROM ${namespace}.${table} t`,
    ).join(' UNION ALL ') + ' ORDER BY name, data';

  async function snapshot(walletId: string) {
    const { rows } = await scoped(walletId, (tx) =>
      tx.query<{ name: string; wallet_id: string; data: string }>(selectAll),
    );
    return [...rows];
  }

  async function seed(wallet: PostgresRepositories, marker: number) {
    const name = wallet.walletId;
    await wallet.init();
    await wallet.withTransaction(async (tx) => {
      await tx.mintRepository.addOrUpdateMint({ ...createDummyMint(), name });
      await tx.keysetRepository.addKeyset({ ...createDummyKeyset(), feePpk: marker });
      await tx.counterRepository.setCounter(mintUrl, keysetId, marker);
      await tx.proofRepository.saveProofs(mintUrl, [createDummyProof({ id: keysetId, C: name })]);
      await tx.keyRingRepository.setPersistedKeyPair({
        publicKeyHex,
        secretKey: new Uint8Array(32).fill(marker),
        purpose: 'p2pk',
        derivationIndex: marker,
      });
      await tx.keyRingRepository.setLastAllocatedIndex('p2pk', marker);
      await tx.authSessionRepository.saveSession(createDummyAuthSession({ accessToken: name }));
      await tx.mintQuoteRepository.upsertMintQuote(createDummyMintQuote({ request: name }));
      await tx.meltQuoteRepository.upsertMeltQuote(createDummyMeltQuote({ request: name }));
      await tx.mintOperationRepository.create(createDummyMintOperation({ request: name }));
      await tx.meltOperationRepository.create(createDummyMeltOperation());
      await tx.receiveOperationRepository.create(createDummyReceiveOperation());
      await tx.sendOperationRepository.create({
        id: 'send',
        mintUrl,
        amount: Amount.from(marker),
        unit: 'sat',
        method: 'default',
        methodData: {},
        createdAt: 0,
        updatedAt: 0,
        state: 'init',
      });
      await tx.paymentRequestReceiveOperationRepository.create(
        createDummyPaymentRequestReceiveOperation(),
      );
      await tx.paymentRequestReceiveAttemptRepository.create(
        createDummyPaymentRequestReceiveAttempt(),
      );
      await tx.mintSwap.operationRepository.create(createMintSwapFixtures().preparing);
      await tx.batchMint.operationRepository.create(createBatchMintFixtures().executing);
    });
    // The adapter exposes legacy rows through read-only projections.
    await scoped(name, async (tx) => {
      await tx.query(
        `INSERT INTO ${namespace}.coco_cashu_mint_quotes
        (mint_url, quote, state, request, amount, unit) VALUES ($1,'legacy','UNPAID',$2,'1','sat')`,
        [mintUrl, name],
      );
      await tx.query(
        `INSERT INTO ${namespace}.coco_cashu_history
        (id, mint_url, type, unit, amount, created_at) VALUES ('history',$1,'mint','sat',$2,0)`,
        [mintUrl, String(marker)],
      );
    });
    const rows = await snapshot(name);
    expect([...new Set(rows.map((row) => row.name))].sort()).toEqual([...WALLET_TABLES].sort());
    expect([...new Set(rows.map((row) => row.wallet_id))]).toEqual([name]);
    return rows;
  }

  it('verifies as the runtime login without DDL privileges and rejects missing or mismatched installations', async () => {
    const { database } = suite;
    const { rows } = await database.query(
      `SELECT current_user AS login, rolsuper, rolbypassrls,
      rolcreatedb, rolcreaterole, has_schema_privilege($1, 'CREATE') AS ddl
      FROM pg_roles WHERE rolname = current_user`,
      [schema],
    );
    expect(rows[0]).toEqual({
      login: role,
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      ddl: false,
    });
    await storage.verify();
    await storage.forWallet().init();
    const missing = new PostgresStorage({
      database,
      schema: schema + '_missing',
      guc,
      migrations: 'verify',
    });
    const error = await missing
      .forWallet()
      .init()
      .catch((error) => error);
    expect(error.message).toContain('has not been migrated');
    expect(database.getSqlState?.(error.cause)).toMatch(/^(42P01|3F000)$/);
    const mismatch = new PostgresStorage({
      database,
      schema,
      guc: 'wrong.setting',
      migrations: 'verify',
    });
    await expect(mismatch.forWallet().init()).rejects.toThrow('different wallet setting');
  });

  it('fails closed without a wallet setting and rejects inserts or reassignment outside the scope', async () => {
    const wallet = storage.forWallet('guarded');
    await seed(wallet, 1);
    const { database } = suite;
    expect((await database.query(selectAll)).rows).toHaveLength(0);
    const insert = `INSERT INTO ${counters} (wallet_id, mint_url, keyset_id, counter)
      VALUES ('another', 'mint', 'keyset', 10)`;
    for (const attempt of [
      () =>
        database.query(`INSERT INTO ${counters} (mint_url, keyset_id, counter)
        VALUES ('mint', 'keyset', 10)`),
      () => database.query(insert),
      () => scoped(wallet.walletId, (tx) => tx.query(insert)),
      () =>
        scoped(wallet.walletId, (tx) => tx.query(`UPDATE ${counters} SET wallet_id = 'another'`)),
    ]) {
      const error = await attempt().catch((error) => error);
      expect(database.getSqlState?.(error)).toBe('42501');
    }
    expect(await snapshot('another')).toHaveLength(0);
  });

  it('isolates identical keys across every table, including raw reads, updates and deletes', async () => {
    const a = storage.forWallet('a');
    const b = storage.forWallet('b');
    const beforeA = await seed(a, 11);
    const beforeB = await seed(b, 22);
    for (const [wallet, other, marker] of [
      [a, b, 11],
      [b, a, 22],
    ] as const) {
      const name = wallet.walletId;
      await wallet.withTransaction(async (tx) => {
        expect((await tx.mintRepository.getMintByUrl(mintUrl)).name).toBe(name);
        expect((await tx.keysetRepository.getKeysetById(mintUrl, keysetId))?.feePpk).toBe(marker);
        expect((await tx.counterRepository.getCounter(mintUrl, keysetId))?.counter).toBe(marker);
        expect((await tx.proofRepository.getProofBySecret(mintUrl, 'secret'))?.C).toBe(name);
        expect((await tx.authSessionRepository.getSession(mintUrl))?.accessToken).toBe(name);
        expect((await tx.keyRingRepository.getPersistedKeyPair(publicKeyHex))?.secretKey[0]).toBe(
          marker,
        );
        expect(
          (await tx.mintQuoteRepository.getMintQuoteById(createDummyMintQuote()))?.request,
        ).toBe(name);
        expect(
          (await tx.meltQuoteRepository.getMeltQuoteById(createDummyMeltQuote()))?.request,
        ).toBe(name);
        expect((await tx.sendOperationRepository.getById('send'))?.amount.toNumber()).toBe(marker);
        expect(
          (await tx.historyRepository.getHistoryEntryById('legacy:history'))?.amount.toNumber(),
        ).toBe(marker);
      });
      await scoped(name, async (tx) => {
        for (const table of WALLET_TABLES) {
          const target = `${namespace}.${table}`;
          for (const sql of [
            `SELECT * FROM ${target}`,
            `UPDATE ${target} SET wallet_id = wallet_id`,
            `DELETE FROM ${target}`,
          ]) {
            expect((await tx.query(sql + ' WHERE wallet_id = $1', [other.walletId])).rowCount).toBe(
              0,
            );
          }
        }
      });
    }
    expect(await snapshot(a.walletId)).toEqual(beforeA);
    expect(await snapshot(b.walletId)).toEqual(beforeB);
  }, 15000);

  it('serializes same-wallet writers, maps lock timeouts and lets another wallet commit', async () => {
    const a = storage.forWallet('locked');
    const b = storage.forWallet('independent', { lockTimeoutMs: 500 });
    const contender = storage.forWallet(a.walletId, { lockTimeoutMs: 50 });
    let waiting: Promise<void> | undefined;
    let observed: number | undefined;
    try {
      await a.withTransaction(async (tx) => {
        await tx.counterRepository.setCounter(mintUrl, keysetId, 7);
        waiting = a.withTransaction(async (second) => {
          observed = (await second.counterRepository.getCounter(mintUrl, keysetId))?.counter;
        });
        // Wait for PostgreSQL to confirm contention on this suite's unique login.
        const deadline = Date.now() + 2000;
        while (true) {
          const result = await suite.database.query(`SELECT 1 FROM pg_locks l
            JOIN pg_stat_activity a ON l.pid = a.pid
            WHERE l.locktype = 'advisory' AND NOT l.granted AND a.usename = current_user`);
          if (result.rowCount) break;
          if (Date.now() > deadline) throw new Error('No blocked wallet writer observed');
        }
        await b.withTransaction((other) =>
          other.counterRepository.setCounter(mintUrl, keysetId, 9),
        );
        expect((await b.counterRepository.getCounter(mintUrl, keysetId))?.counter).toBe(9);
        const error = await contender.withTransaction(async () => {}).catch((error) => error);
        expect(error).toBeInstanceOf(RepositoryTransactionConflictError);
        expect(suite.database.getSqlState?.(error.cause)).toBe('55P03');
      });
    } finally {
      await waiting;
    }
    expect(observed).toBe(7);
  });

  it('rolls back a late delete failure and wipes only the requested wallet through either API', async () => {
    const a = storage.forWallet('wipe');
    const b = storage.forWallet('keep');
    const beforeA = await seed(a, 5);
    const beforeB = await seed(b, 6);
    await suite.admin.query(`CREATE FUNCTION ${namespace}.fail_delete() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'abort deletion'; END $$`);
    await suite.admin
      .query(`CREATE TRIGGER fail_delete BEFORE DELETE ON ${namespace}.coco_cashu_mints
      FOR EACH ROW EXECUTE FUNCTION ${namespace}.fail_delete()`);
    try {
      await expect(storage.deleteWallet(a.walletId)).rejects.toThrow('abort deletion');
      expect(await snapshot(a.walletId)).toEqual(beforeA);
    } finally {
      await suite.admin.query(`DROP TRIGGER fail_delete ON ${namespace}.coco_cashu_mints`);
    }
    await a.deleteWalletData();
    expect(await snapshot(a.walletId)).toHaveLength(0);
    expect(await snapshot(b.walletId)).toEqual(beforeB);
    await seed(a, 7);
    await storage.deleteWallet(a.walletId);
    expect(await snapshot(a.walletId)).toHaveLength(0);
    expect(await snapshot(b.walletId)).toEqual(beforeB);
  }, 15000);

  it('uses the default wallet when omitted and keeps named wallets separate', async () => {
    await storage.forWallet().counterRepository.setCounter(mintUrl, keysetId, 1);
    await storage.forWallet('named').counterRepository.setCounter(mintUrl, keysetId, 2);
    expect(
      (await storage.forWallet('default').counterRepository.getCounter(mintUrl, keysetId))?.counter,
    ).toBe(1);
    expect(
      (await storage.forWallet('named').counterRepository.getCounter(mintUrl, keysetId))?.counter,
    ).toBe(2);
  });
}
