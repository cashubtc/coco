# Storage Adapters

Coco does not assume that a particular storage API is available. Choose the built-in adapter for
your runtime, initialize it, and pass it to `initializeCoco`.

```ts
import { initializeCoco } from '@cashu/coco-core';
import { SqliteRepositories } from '@cashu/coco-sqlite';

const repo = new SqliteRepositories({ database: db });
await repo.init();
const coco = await initializeCoco({
  repo,
  seedGetter,
  // other params
});
```

## Custom adapters and compatibility

Custom storage adapters are a supported extension path. Implement `Repositories` from
`@cashu/coco-core/adapter` for your backend, initialize it, and pass it to
`initializeCoco({ repo, seedGetter })`, just as with a supplied adapter.

Starting with **v3**, the repository implementation contract is **unstable** across minor releases.
Normal setup and use of the supplied adapters retain semantic versioning guarantees. Before building
or upgrading a custom adapter, read the
[repository compatibility policy](https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility).

### Preserving spending authority

For a Cashu v3 proof (keyset prefix `02`), `secret` is a public point. The Wallet also needs
`CoreProof.spend_info` to spend a bearer proof. Store the complete optional object in
`ProofRepository.saveProofs` and return it on every read. Preserve all fields, including any
disclosed tree, across reservations, state changes, backups and recovery. No repository method
was added. Proofs from `00` and `01` keysets keep their original secrets and omit this field.

The supplied SQLite adapters add nullable `spendInfoJson TEXT` in migration
`047_proof_spend_info`. IndexedDB version 37 adds the same optional field without indexing it.
Legacy rows need no backfill. Custom adapters can use an equivalent nullable JSON value.
Keep this data in the same transaction as the proof and its ownership. Restore rejects
conflicting spending information, including a stored proof missing the recovered key.

Preserve `SerializedOutput.spendInfo` in every saved output plan, including Send reclaim and Melt
change and swap plans. Keep the hexadecimal `blindingFactor` and accept older plans without
`spendInfo`. Test a close and reopen using `runProofRepositoryContract` from
`@cashu/coco-adapter-tests`. These storage changes leave v3 keyset admission disabled.
Once a store contains v3 value, downgrading to a writer that discards these fields can
make proofs unspendable.

## Security

Coco's built-in storage adapters do not encrypt wallet data at rest. Stored data can include
bearer proofs, proof secrets, spending keys in proofs and output plans, P2PK private keys, and
NUT-20 mint-quote private keys. Treat the underlying database and any associated journals,
write-ahead logs, and backups as sensitive.

In-process events, operation snapshots, history entries and plugin access can expose the same
proofs and plans. Keep spending material out of diagnostics and external status views. Share
bearer keys only with the intended payment recipient.

The embedding application is responsible for storage protection. Applications that require
encryption at rest should use an encrypted database, encrypted filesystem or platform storage, or
a storage implementation that provides the required protection. Ensure that the chosen protection
also covers database journals and backups.

Back up and restore keypairs and key-derivation high-water metadata together. A full database
deletion intentionally starts a new local allocation namespace. Restoring a historical snapshot can
reproduce deterministic keys created after that snapshot when the same Wallet Seed is reused;
applications must avoid exposing post-snapshot quote keys or rotate to a new seed/allocation
namespace.

## SQLite adapter public API

The SQLite adapter packages share the same public shape. Import
`SqliteRepositories` from the package that matches your runtime, open the
database with that runtime's SQLite driver, and pass the already-opened database
instance through the `database` option.

Your application owns the database lifecycle. The Coco adapter creates schema
and runs migrations when you call `repo.init()`, but it does not open or close
the underlying database.

The public SQLite adapter packages expose the repository aggregate and its
option type. Migration helpers, database wrapper classes, and individual
repository classes are internal implementation details.

## @cashu/coco-indexeddb

Implements Repositories using the IndexedDB Browser API.

Installation:

```sh
npm i @cashu/coco-indexeddb
```

Usage:

```ts
import { initializeCoco } from '@cashu/coco-core';
import { IndexedDbRepositories } from '@cashu/coco-indexeddb';

const repo = new IndexedDbRepositories({ name: 'your-db-name' });
const coco = await initializeCoco({
  repo,
  seedGetter,
});
```

## @cashu/coco-expo-sqlite

Installation:

```sh
npm i @cashu/coco-expo-sqlite
# @cashu/coco-expo-sqlite expects an Expo SQLite client to be passed
npx expo install expo-sqlite
```

Usage:

```ts
import { initializeCoco } from '@cashu/coco-core';
import { SqliteRepositories } from '@cashu/coco-expo-sqlite';
import { openDatabaseAsync } from 'expo-sqlite';

// Open the Expo SQLite database in your application
const db = await openDatabaseAsync('coco-demo.db');
// Pass the already-opened database to the storage implementation
const repo = new SqliteRepositories({ database: db });
const coco = await initializeCoco({
  repo,
  seedGetter,
});
```

`ExpoSqliteRepositories` and `ExpoSqliteRepositoriesOptions` are available as
soft-migration aliases for `SqliteRepositories` and
`SqliteRepositoriesOptions`.

## @cashu/coco-sqlite

Installation:

```sh
npm i @cashu/coco-sqlite
npm i better-sqlite3
```

Usage:

```ts
import { initializeCoco } from '@cashu/coco-core';
import { SqliteRepositories } from '@cashu/coco-sqlite';
import Database from 'better-sqlite3';

// Open the better-sqlite3 database in your application
const db = new Database('./test.db');
// Pass the already-opened database to the storage implementation
const repo = new SqliteRepositories({ database: db });
const coco = await initializeCoco({
  repo,
  seedGetter,
});
```

## @cashu/coco-sqlite-bun

SQLite adapter for Bun runtime using Bun's built-in `bun:sqlite` module.

Installation:

```sh
npm i @cashu/coco-sqlite-bun
```

Usage:

```ts
import { initializeCoco } from '@cashu/coco-core';
import { SqliteRepositories } from '@cashu/coco-sqlite-bun';
import { Database } from 'bun:sqlite';

// Open the bun:sqlite database in your application
const db = new Database('./test.db');
// Pass the already-opened database to the storage implementation
const repo = new SqliteRepositories({ database: db });
const coco = await initializeCoco({
  repo,
  seedGetter,
});
```

**Note:** This adapter is specifically designed for Bun runtime environments. For
Node.js environments, use `@cashu/coco-sqlite` instead.

## @cashu/coco-postgres

Store one Wallet or multiple Wallets in PostgreSQL. Your application supplies a
`PostgresDatabase` and owns the connection pool. See the
[PostgreSQL adapter README](https://github.com/cashubtc/coco/blob/master/packages/postgres/README.md)
for complete Bun.SQL and node-postgres bindings.

```sh
npm install @cashu/coco-postgres @cashu/coco-core @cashu/cashu-ts@5.0.0-rc.13
```

For a single Wallet, `init()` runs migrations in the `public` schema and uses `walletId: 'default'`.

```ts
import { initializeCoco } from '@cashu/coco-core';
import { PostgresRepositories } from '@cashu/coco-postgres';
import { database } from './database.js';

const repo = new PostgresRepositories({ database });
await repo.init();
const coco = await initializeCoco({ repo, seedGetter });
```

For multiple Wallets, migrate with a schema owner using
`await adminStorage.migrate({ runtimeRole: 'coco_runtime' })`. Connect as a separate
`NOSUPERUSER NOBYPASSRLS` runtime role and create a shared `PostgresStorage` with
`migrations: 'verify'`. Authorize each Wallet ID before calling `storage.forWallet(walletId)`.
Initialize the returned repositories as above. Row-level security isolates Wallet data, while
the host ensures only one Coco Session per Wallet store drives network effects.
