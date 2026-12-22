import { SQL } from 'bun';
import { afterAll, beforeAll, describe } from 'bun:test';
import pg from 'pg';
import {
  DEFAULT_RLS_GUC,
  migratePostgresSchema,
  PostgresRepositories,
  type PostgresDatabase,
} from '../index.ts';
import { quoteIdent, quoteLiteral } from '../scope.ts';
import { bunSqlDatabase } from './bunSqlDatabase.ts';
import { pgDatabase } from './pgDatabase.ts';

const postgresUrl = process.env.POSTGRES_URL;
export type Driver = 'Bun.SQL' | 'pg.Pool';

export function describePostgres(name: string, suite: () => void) {
  describe.skipIf(!postgresUrl)(postgresUrl ? name : `${name} (requires POSTGRES_URL)`, suite);
}

interface Connection {
  database: PostgresDatabase;
  close(): Promise<void>;
}

function connect(driver: Driver, connectionString = postgresUrl): Connection {
  if (!connectionString) throw new Error('POSTGRES_URL is required');
  if (driver === 'Bun.SQL') {
    // Bun opens the pool eagerly. Leave room for concurrent wallets without opening
    // ten sockets per fixture, especially when testing two independent roots.
    const sql = new SQL(connectionString, { max: 4 });
    return { database: bunSqlDatabase(sql), close: () => sql.close() };
  }
  const pool = new pg.Pool({ connectionString });
  return { database: pgDatabase(pool), close: () => pool.end() };
}

// Release clients before dropping the schema, and its grants before dropping the login.
export function useSchema(driver: Driver, runtimeRole?: string) {
  const schema = 'Coco_' + crypto.randomUUID().replaceAll('-', '');
  const guc = driver === 'Bun.SQL' ? DEFAULT_RLS_GUC : 'test_coco.current_wallet';
  let cleanup: AsyncDisposableStack | undefined;
  let admin: PostgresDatabase;
  let database: PostgresDatabase;

  beforeAll(async () => {
    await using setup = new AsyncDisposableStack();
    const connection = connect(driver);
    admin = connection.database;
    setup.defer(connection.close);
    const login = new URL(postgresUrl!);
    if (runtimeRole) {
      login.username = runtimeRole;
      login.password = crypto.randomUUID();
      await admin.query(`CREATE ROLE ${quoteIdent(runtimeRole)}
        LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD ${quoteLiteral(login.password)}`);
      setup.defer(async () => {
        await admin.query(`DROP ROLE ${quoteIdent(runtimeRole)}`);
      });
    }
    setup.defer(async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
    });
    if (runtimeRole) {
      // Exercise grants on a previously installed schema as well as a fresh migration.
      await migratePostgresSchema(admin, { schema, guc });
      await migratePostgresSchema(admin, { schema, guc, runtimeRole });
      const runtime = connect(driver, login.href);
      setup.defer(runtime.close);
      database = runtime.database;
    } else {
      database = admin;
    }
    cleanup = setup.move();
  }, 15000);
  afterAll(() => cleanup?.disposeAsync());

  return {
    schema,
    guc,
    get admin() {
      return admin;
    },
    get database() {
      return database;
    },
  };
}

export function useRepositories(driver: Driver) {
  const suite = useSchema(driver);
  beforeAll(
    () => migratePostgresSchema(suite.admin, { schema: suite.schema, guc: suite.guc }),
    15000,
  );

  async function createRepositories(walletId: string = crypto.randomUUID()) {
    let connection: Connection;
    async function open() {
      connection = connect(driver);
      try {
        const repositories = new PostgresRepositories({
          database: connection.database,
          schema: suite.schema,
          guc: suite.guc,
          walletId,
          migrations: 'verify',
        });
        await repositories.init();
        return repositories;
      } catch (error) {
        await connection.close();
        throw error;
      }
    }
    return {
      repositories: await open(),
      get database() {
        return connection.database;
      },
      async reopen() {
        await connection.close();
        return open();
      },
      dispose: () => connection.close(),
    };
  }

  async function createSharedRepositories() {
    const first = await createRepositories();
    try {
      const second = await createRepositories(first.repositories.walletId);
      return {
        first: first.repositories,
        second: second.repositories,
        async dispose() {
          await Promise.all([first.dispose(), second.dispose()]);
        },
      };
    } catch (error) {
      await first.dispose();
      throw error;
    }
  }
  return { createRepositories, createSharedRepositories };
}
