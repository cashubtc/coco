import { RepositoryTransactionConflictError } from '@cashu/coco-core/adapter';
import { beforeAll, expect, test } from 'bun:test';
import {
  migratePostgresSchema,
  POSTGRES_SCHEMA_VERSION,
  verifyPostgresSchema,
  type PostgresDatabase,
} from '../index.ts';
import { isPostgresTransactionConflict, resolveSqlState } from '../database.ts';
import { WALLET_TABLES } from '../schema.ts';
import {
  PostgresScopedExecutor,
  quoteIdent,
  quoteLiteral,
  validateGucName,
  validateRoleName,
  validateSchemaName,
  validateTimeoutMs,
  validateWalletId,
} from '../scope.ts';
import { describePostgres, useSchema } from './harness.ts';

test('wallet and SQL identifiers are validated before use', () => {
  for (const id of ['', ' \t']) expect(() => validateWalletId(id)).toThrow();
  for (const name of ['', '1abc', 'a.b', 'a"b', 'a'.repeat(64)]) {
    expect(() => validateRoleName(name)).toThrow();
    expect(() => validateSchemaName(name)).toThrow();
  }
  for (const name of ['no_namespace', 'x.', 'x.y.z', 'x.y-z', 'x.' + 'a'.repeat(64)]) {
    expect(() => validateGucName(name)).toThrow();
  }
  for (const ms of [0, -1, 0.1, NaN, Infinity]) expect(() => validateTimeoutMs(ms, 'ms')).toThrow();
  validateRoleName('coco-$role');
  validateSchemaName('_'.repeat(63));
  validateGucName('a'.repeat(63) + '.' + 'b'.repeat(63));
  expect(quoteIdent('a"b')).toBe('"a""b"');
  expect(quoteLiteral("a'b")).toBe("'a''b'");
});

for (const driver of ['Bun.SQL', 'pg.Pool'] as const) {
  describePostgres(`${driver} schema and transactions`, () => {
    const runtimeRole = 'coco-runtime-' + crypto.randomUUID();
    const suite = useSchema(driver, runtimeRole);
    const { schema, guc } = suite;
    const options = { schema, guc };
    const namespace = quoteIdent(schema);
    const migrations = `${namespace}.coco_cashu_migrations`;
    const counters = `${namespace}.coco_cashu_counters`;
    const insert = `INSERT INTO ${counters} (mint_url, keyset_id, counter) VALUES ('mint', 'keyset', $1)`;
    let database: PostgresDatabase;

    function scope(walletId: string) {
      return new PostgresScopedExecutor({ ...options, database, walletId });
    }

    beforeAll(() => {
      database = suite.database;
    });

    test('reapplying migrations and grants leaves a single version readable without DDL privileges', async () => {
      await migratePostgresSchema(suite.admin, { ...options, runtimeRole });
      await verifyPostgresSchema(database, options);
      const { rows } = await database.query(
        `SELECT version, current_user AS role,
        has_schema_privilege($1, 'CREATE') AS can_create FROM ${migrations}`,
        [schema],
      );
      expect([...rows]).toEqual([
        { version: POSTGRES_SCHEMA_VERSION, role: runtimeRole, can_create: false },
      ]);
      await expect(database.query(`DELETE FROM ${migrations}`)).rejects.toThrow();
      await expect(
        verifyPostgresSchema(database, { schema, guc: 'wrong.setting' }),
      ).rejects.toThrow('different wallet setting');
    });

    test('verification rejects absent and outdated schemas', async () => {
      await expect(
        verifyPostgresSchema(suite.admin, { schema: schema + '_missing' }),
      ).rejects.toThrow('not been migrated');
      await suite.admin.query(`UPDATE ${migrations} SET version = 0`);
      try {
        await expect(verifyPostgresSchema(database, options)).rejects.toThrow('version');
      } finally {
        await suite.admin.query(`UPDATE ${migrations} SET version = $1`, [POSTGRES_SCHEMA_VERSION]);
      }
    });

    test('every wallet table enforces RLS, scopes its indexes and grants runtime access', async () => {
      const { rows } = await database.query<{ name: string }>(
        `
        SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_policy p ON p.polrelid = c.oid
        WHERE n.nspname = $1 AND c.relrowsecurity AND c.relforcerowsecurity
          AND p.polname = 'coco_wallet_isolation' AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL
          AND has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'INSERT')
          AND has_table_privilege(c.oid, 'UPDATE') AND has_table_privilege(c.oid, 'DELETE')`,
        [schema],
      );
      expect(rows.map((row) => row.name).sort()).toEqual([...WALLET_TABLES].sort());
      expect(rows.length).toBe(20);
      const indexes = await database.query(
        `SELECT indexname FROM pg_indexes
        WHERE schemaname = $1 AND tablename <> 'coco_cashu_migrations'
        AND indexdef NOT LIKE '%(wallet_id,%'`,
        [schema],
      );
      expect(indexes.rows.length).toBe(0);
    });

    test('root reads take read-only snapshots and bound calls share the owning transaction', async () => {
      const root = new PostgresScopedExecutor({ database, ...options, statementTimeoutMs: 250 });
      const { rows } = await root.runRead((tx) =>
        tx.query(`SELECT
        current_setting('transaction_isolation') AS isolation,
        current_setting('transaction_read_only') AS read_only,
        current_setting('statement_timeout') AS timeout`),
      );
      expect(rows[0]).toEqual({ isolation: 'repeatable read', read_only: 'on', timeout: '250ms' });
      const failure = new Error('roll back the callback');
      await expect(
        root.runWalletTransaction(async (tx) => {
          const bound = new PostgresScopedExecutor(root, tx);
          await bound.runWrite((inner) => inner.query(insert, [1]));
          expect(await bound.runRead(async (inner) => inner === tx)).toBe(true);
          await expect(bound.runWalletTransaction(async () => {})).rejects.toThrow('Nested');
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect((await root.runRead((tx) => tx.query(`SELECT * FROM ${counters}`))).rows.length).toBe(
        0,
      );
    });

    test('only contention is retryable, including wrapped callback errors', async () => {
      const wallet = scope('errors');
      for (const cause of [
        { code: '40001' },
        { sqlState: '40p01' },
        { sqlstate: '55p03' },
        { errno: '40001' },
      ]) {
        const failure = new Error('driver wrapper', { cause });
        const error = await wallet
          .runWrite(async () => {
            throw failure;
          })
          .catch((error) => error);
        expect(error).toBeInstanceOf(RepositoryTransactionConflictError);
        expect(error.cause).toBe(failure);
      }
      for (const code of ['08006', '08007', '40003', '23505', '57014', 'ECONNRESET']) {
        const error = Object.assign(new Error('not contention'), { code });
        await expect(
          wallet.runWrite(async () => {
            throw error;
          }),
        ).rejects.toBe(error);
      }
      const cyclic = new Error('cycle');
      cyclic.cause = cyclic;
      expect(isPostgresTransactionConflict(database, cyclic)).toBe(false);
    });

    test('commit maps serialization failures and preserves connection errors', async () => {
      await suite.admin.query(`CREATE FUNCTION ${namespace}.fail_commit() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit failure' USING ERRCODE = NEW.wallet_id; END $$`);
      await suite.admin.query(`CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT ON ${counters}
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.wallet_id IN ('40001', '08006'))
        EXECUTE FUNCTION ${namespace}.fail_commit()`);
      for (const state of ['40001', '08006']) {
        const wallet = scope(state);
        let completed = false;
        const error = await wallet
          .runWrite(async (tx) => {
            await tx.query(insert, [4]);
            completed = true;
          })
          .catch((error) => error);
        expect(completed).toBe(true);
        expect(error instanceof RepositoryTransactionConflictError).toBe(state === '40001');
        expect(resolveSqlState(database, error)).toBe(state);
        expect(
          (await wallet.runRead((tx) => tx.query(`SELECT * FROM ${counters}`))).rows.length,
        ).toBe(0);
      }
    });
  });
}
