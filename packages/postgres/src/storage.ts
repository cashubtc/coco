import type { PostgresDatabase } from './database.ts';
import type { MigratePostgresSchemaOptions, PostgresMigrationMode } from './schema.ts';
import { migratePostgresSchema, verifyPostgresSchema } from './schema.ts';
import {
  DEFAULT_RLS_GUC,
  DEFAULT_SCHEMA,
  validateGucName,
  validateRoleName,
  validateSchemaName,
  validateTimeoutMs,
} from './scope.ts';
import { PostgresRepositories, validateMigrationMode } from './repositories.ts';

export interface PostgresStorageOptions {
  /** Shared PostgreSQL database handle (typically backed by a host connection pool). */
  readonly database: PostgresDatabase;
  /** Schema containing the Coco tables. Defaults to `'public'`. */
  readonly schema?: string;
  /** Transaction-local PostgreSQL setting read by RLS policies. Defaults to `'coco.wallet_id'`. */
  readonly guc?: string;
  /** Default migration policy for `forWallet()` repository instances. Defaults to `'auto'`. */
  readonly migrations?: PostgresMigrationMode;
  /** Optional default `runtimeRole` granted access by `migrate()`. */
  readonly runtimeRole?: string;
  /** Optional transaction-local `lock_timeout` in milliseconds for wallet write transactions. */
  readonly lockTimeoutMs?: number;
  /** Optional transaction-local `statement_timeout` in milliseconds. */
  readonly statementTimeoutMs?: number;
}

export interface PostgresWalletScopeOverrides {
  readonly migrations?: PostgresMigrationMode;
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
}

/**
 * Shared multi-wallet factory holding PostgreSQL connection and schema settings.
 *
 * Call `migrate()` once with a privileged connection during deployment, then call
 * `forWallet(walletId)` to create cheap wallet-scoped `PostgresRepositories` instances per session.
 */
export class PostgresStorage {
  readonly database: PostgresDatabase;
  readonly schema: string;
  readonly guc: string;
  readonly migrations: PostgresMigrationMode;
  readonly runtimeRole?: string;
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;

  constructor(options: PostgresStorageOptions) {
    const schema = options.schema ?? DEFAULT_SCHEMA;
    const guc = options.guc ?? DEFAULT_RLS_GUC;
    const migrations = options.migrations ?? 'auto';
    validateSchemaName(schema);
    validateGucName(guc);
    validateMigrationMode(migrations);
    if (options.runtimeRole !== undefined) validateRoleName(options.runtimeRole);
    if (options.lockTimeoutMs !== undefined) {
      validateTimeoutMs(options.lockTimeoutMs, 'lockTimeoutMs');
    }
    if (options.statementTimeoutMs !== undefined) {
      validateTimeoutMs(options.statementTimeoutMs, 'statementTimeoutMs');
    }

    this.database = options.database;
    this.schema = schema;
    this.guc = guc;
    this.migrations = migrations;
    this.runtimeRole = options.runtimeRole;
    this.lockTimeoutMs = options.lockTimeoutMs;
    this.statementTimeoutMs = options.statementTimeoutMs;
  }

  /** Install or update the Coco schema and RLS policies using this storage's database handle. */
  async migrate(options?: Pick<MigratePostgresSchemaOptions, 'runtimeRole'>): Promise<void> {
    await migratePostgresSchema(this.database, {
      schema: this.schema,
      guc: this.guc,
      runtimeRole: options?.runtimeRole ?? this.runtimeRole,
    });
  }

  /** Verify the installed schema version and RLS setting without running DDL. */
  async verify(): Promise<void> {
    await verifyPostgresSchema(this.database, {
      schema: this.schema,
      guc: this.guc,
    });
  }

  /** Create a wallet-scoped `PostgresRepositories` instance sharing this storage's configuration. */
  forWallet(walletId?: string, overrides?: PostgresWalletScopeOverrides): PostgresRepositories {
    return new PostgresRepositories({
      database: this.database,
      walletId,
      schema: this.schema,
      guc: this.guc,
      migrations: overrides?.migrations ?? this.migrations,
      lockTimeoutMs: overrides?.lockTimeoutMs ?? this.lockTimeoutMs,
      statementTimeoutMs: overrides?.statementTimeoutMs ?? this.statementTimeoutMs,
    });
  }

  /** Atomically delete all persisted rows belonging to the given wallet inside its RLS scope. */
  async deleteWallet(walletId: string): Promise<void> {
    await this.forWallet(walletId, { migrations: 'skip' }).deleteWalletData();
  }
}
