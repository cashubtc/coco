# @cashu/coco-postgres

Store one Wallet or many in PostgreSQL. Each repository instance scopes queries to one
`walletId`. Wallet tables also enforce PostgreSQL row-level security (RLS) using a transaction-local
setting, so Wallets can share a schema and connection pool.

The adapter has zero runtime dependencies. Your application supplies a `PostgresDatabase`, owns
the pool and provides the Wallet Seed to Coco.

## Installation

```sh
npm install @cashu/coco-postgres @cashu/coco-core @cashu/cashu-ts@5.0.0-rc.13
```

Choose one driver binding below. Each example exports a `database` you can use in the quickstart.
Set `POSTGRES_URL` to your connection string. Keep the pool open until all Coco Sessions using it
have been disposed.

## Bun.SQL

Bun includes the driver. Save this as `database.ts`. Bun interprets an array returned by
`sql.begin` as a query batch, so the wrapper preserves callbacks that return arrays of records.

```ts
import { SQL } from 'bun';
import type {
  PostgresDatabase,
  PostgresTransaction,
  PostgresTransactionOptions,
  PostgresValue,
} from '@cashu/coco-postgres';

function transactionOptions(options: PostgresTransactionOptions = {}): string {
  const { isolationLevel, readOnly } = options;
  return [
    isolationLevel && `ISOLATION LEVEL ${isolationLevel.toUpperCase()}`,
    readOnly === undefined ? undefined : readOnly ? 'READ ONLY' : 'READ WRITE',
  ]
    .filter(Boolean)
    .join(' ');
}

function executor(sql: SQL): PostgresTransaction {
  return {
    async query<Row>(statement: string, params: readonly PostgresValue[] = []) {
      const result = await sql.unsafe<Row[] & { count?: number }>(statement, [...params]);
      return { rows: result, rowCount: result.count ?? result.length };
    },
  };
}

export function bunSqlDatabase(sql: SQL): PostgresDatabase {
  return {
    ...executor(sql),
    async transaction(fn, options) {
      // Bun treats arrays returned from begin as batches of queries.
      const { value } = await sql.begin(transactionOptions(options), async (tx) => ({
        value: await fn(executor(tx)),
      }));
      return value;
    },
    getSqlState(error) {
      return error instanceof SQL.PostgresError ? error.errno : undefined;
    },
  };
}

export const sql = new SQL(process.env.POSTGRES_URL!);
export const database = bunSqlDatabase(sql);
```

## pg (node-postgres)

Install the driver and its TypeScript declarations, then save this alternative as `database.ts`.

```sh
npm install pg
npm install --save-dev @types/pg
```

A transaction must use the same checked-out client for every statement. If rollback fails,
discard that client and propagate the original error.

```ts
import pg from 'pg';
import type {
  PostgresDatabase,
  PostgresTransaction,
  PostgresTransactionOptions,
  PostgresValue,
} from '@cashu/coco-postgres';

function transactionOptions(options: PostgresTransactionOptions = {}): string {
  const { isolationLevel, readOnly } = options;
  return [
    isolationLevel && `ISOLATION LEVEL ${isolationLevel.toUpperCase()}`,
    readOnly === undefined ? undefined : readOnly ? 'READ ONLY' : 'READ WRITE',
  ]
    .filter(Boolean)
    .join(' ');
}

function executor(client: pg.Pool | pg.PoolClient): PostgresTransaction {
  return {
    async query<Row>(statement: string, params: readonly PostgresValue[] = []) {
      const result = await client.query(statement, [...params]);
      return { rows: result.rows as Row[], rowCount: result.rowCount ?? result.rows.length };
    },
  };
}

export function pgDatabase(pool: pg.Pool): PostgresDatabase {
  return {
    ...executor(pool),
    async transaction(fn, options) {
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query(`BEGIN ${transactionOptions(options)}`);
        const result = await fn(executor(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Discard a broken connection without hiding the original transaction outcome.
          discard = true;
        }
        throw error;
      } finally {
        client.release(discard);
      }
    },
    getSqlState(error) {
      return error instanceof pg.DatabaseError ? error.code : undefined;
    },
  };
}

export const pool = new pg.Pool({ connectionString: process.env.POSTGRES_URL });
export const database = pgDatabase(pool);
```

## Single Wallet

Use a database user with permission to create tables in `public`. Supply a `seedGetter` that
returns the same Wallet Seed each time you open this Wallet.

```ts
import { initializeCoco } from '@cashu/coco-core';
import { PostgresRepositories } from '@cashu/coco-postgres';
import { database } from './database.js';

export async function openWallet(seedGetter: () => Promise<Uint8Array>) {
  const repo = new PostgresRepositories({ database });
  await repo.init();
  return initializeCoco({ repo, seedGetter });
}
```

The defaults are `walletId: 'default'` and `migrations: 'auto'`. Calling `init()` installs or
updates the schema. At shutdown, await `coco.dispose()` on the returned Manager, then close the
pool with `await sql.close()` or `await pool.end()`.

## Multiple Wallets in production

### Deploy the schema

Create a dedicated login once and configure its authentication through your deployment system.
Keep it separate from the schema owner and any role that can bypass RLS.

```sql
CREATE ROLE coco_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
```

Run the following during deployment with a privileged migration connection. Here
`adminDatabase` uses the driver binding above with the schema owner's credentials. The migration
creates the schema, installs the tables and policies, and grants the existing runtime role schema
usage, read access to migration metadata and read/write access to Wallet tables. Repeating it
reapplies the grants.

```ts
import { PostgresStorage } from '@cashu/coco-postgres';

const admin = new PostgresStorage({ database: adminDatabase, schema: 'wallets' });
await admin.migrate({ runtimeRole: 'coco_runtime' });
```

### Open a Wallet at runtime

Connect as `coco_runtime`. Share one `PostgresStorage` across Wallets. Resolve a stable, nonempty
`walletId` and the matching seed from the authenticated user's authorized Wallets. Keep SQL access
and pool credentials inside the trusted application. A caller with arbitrary SQL access can set
the Wallet setting directly.

```ts
import { initializeCoco } from '@cashu/coco-core';
import { PostgresStorage } from '@cashu/coco-postgres';
import { database } from './database.js';

const storage = new PostgresStorage({ database, schema: 'wallets', migrations: 'verify' });

export async function openWallet(walletId: string, seedGetter: () => Promise<Uint8Array>) {
  const repo = storage.forWallet(walletId);
  await repo.init();
  return initializeCoco({ repo, seedGetter });
}
```

Allow **one effect-driving Coco Session per Wallet store** across all processes. Enforce this
before initialization, which can run Operation Recovery and contact mints. The database lock
serializes local writes only. Dispose the old session before handing ownership to another host.

For an authorized, permanent deletion, stop all access to the Wallet first. Then call
`await storage.deleteWallet(walletId)` to atomically delete its rows, including proofs, private
keys and allocation counters. This can destroy spendable funds. Protect the database, logs and
backups as sensitive data. The adapter does not encrypt them.

## Options and transaction behavior

| Option               | Default            | Behavior                                                                                                          |
| -------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `schema`             | `'public'`         | PostgreSQL schema shared by the Wallets. Use the same name for deployment and runtime.                            |
| `guc`                | `'coco.wallet_id'` | Transaction-local setting used by RLS. Use a `namespace.name` and keep it fixed for the schema's lifetime.        |
| `migrations`         | `'auto'`           | `'verify'` checks the recorded version and setting without DDL. `'skip'` leaves all setup and checks to the host. |
| `lockTimeoutMs`      | Server setting     | Positive integer limiting each lock wait in a Wallet write transaction.                                           |
| `statementTimeoutMs` | Server setting     | Positive integer limiting each statement in Wallet reads and writes.                                              |

`storage.verify()` checks an installation explicitly. The second argument to `forWallet` can
override the migration mode and timeouts for one Wallet.

Standalone reads use read-only `REPEATABLE READ`. Writes use `READ COMMITTED` and acquire
`pg_advisory_xact_lock` on a hash of the schema and Wallet ID before doing work. Repositories
inside `withTransaction` share the connection, RLS setting, lock and commit. PostgreSQL releases
the lock at transaction end. Different Wallets can write concurrently.

The adapter maps SQLSTATE `40001` (serialization failure), `40P01` (deadlock) and `55P03`
(lock unavailable or lock timeout) in Wallet writes to `RepositoryTransactionConflictError`.
Core can retry the local transaction. Connection failures during commit can leave the outcome
uncertain and propagate unchanged. Check durable state before retrying an operation.

## Development

From the repository root, run the shared Mint suite with Docker. The runner uses `POSTGRES_URL`
if set, otherwise it starts a temporary PostgreSQL 17 container. Use a disposable database where
the test user can create schemas.

```sh
./scripts/test-integration.sh postgres
./scripts/test-integration.sh postgres --custom-unit usd
```

For the driver, repository and RLS tests, export `POSTGRES_URL` with permission to create schemas
and login roles. These tests manage temporary schemas and roles. The Mint entry also requires
`MINT_URL`, so select the local files explicitly when running without a mint.

```sh
bun run build:test:core
cd packages/postgres
bun test src/test/phase1.test.ts src/test/contract.test.ts src/test/mintSwapComposition.test.ts \
  src/test/rls.test.ts src/test/pgParity.test.ts
```
