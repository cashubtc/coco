import { wrapPostgresTransactionError } from './database.ts';
import type { PostgresDatabase, PostgresTransaction } from './database.ts';

export const DEFAULT_WALLET_ID = 'default';
export const DEFAULT_SCHEMA = 'public';
export const DEFAULT_RLS_GUC = 'coco.wallet_id';

export function validateWalletId(walletId: string): void {
  if (typeof walletId !== 'string' || !walletId.trim()) {
    throw new TypeError('walletId must be a non-empty string');
  }
}

const identifier = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

export function validateSchemaName(schema: string): void {
  if (typeof schema !== 'string' || !identifier.test(schema)) {
    throw new TypeError('Invalid PostgreSQL schema name');
  }
}

export function validateGucName(guc: string): void {
  const parts = typeof guc === 'string' ? guc.split('.') : [];
  if (parts.length !== 2 || !parts.every((part) => identifier.test(part))) {
    throw new TypeError('Expected a PostgreSQL setting of the form namespace.name');
  }
}

export function validateRoleName(role: string): void {
  if (typeof role !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_$-]{0,62}$/.test(role)) {
    throw new TypeError('Invalid PostgreSQL role name');
  }
}

export function validateTimeoutMs(ms: number, name: string): void {
  if (!Number.isInteger(ms) || ms < 1) {
    throw new TypeError(`${name} must be a positive integer in milliseconds`);
  }
}

export function quoteIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export interface PostgresScopeContext {
  readonly database: PostgresDatabase;
  readonly walletId?: string;
  readonly schema?: string;
  readonly guc?: string;
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
}

type Work<T> = (tx: PostgresTransaction) => Promise<T>;

class RepositoryTransactionCallbackFailure extends Error {
  constructor(cause: unknown) {
    super('Repository transaction callback failed', { cause });
  }
}

/** Root calls own their transaction. Bound calls share all settings, locks and the commit. */
export class PostgresScopedExecutor {
  readonly database: PostgresDatabase;
  readonly walletId: string;
  readonly schema: string;
  readonly guc: string;
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;

  constructor(
    context: PostgresScopeContext,
    private readonly tx?: PostgresTransaction,
  ) {
    const {
      database,
      walletId = DEFAULT_WALLET_ID,
      schema = DEFAULT_SCHEMA,
      guc = DEFAULT_RLS_GUC,
      lockTimeoutMs,
      statementTimeoutMs,
    } = context;
    validateWalletId(walletId);
    validateSchemaName(schema);
    validateGucName(guc);
    if (lockTimeoutMs !== undefined) validateTimeoutMs(lockTimeoutMs, 'lockTimeoutMs');
    if (statementTimeoutMs !== undefined)
      validateTimeoutMs(statementTimeoutMs, 'statementTimeoutMs');
    this.database = database;
    this.walletId = walletId;
    this.schema = schema;
    this.guc = guc;
    this.lockTimeoutMs = lockTimeoutMs;
    this.statementTimeoutMs = statementTimeoutMs;
  }

  qualify(tableName: string): string {
    return `${quoteIdent(this.schema)}.${quoteIdent(tableName)}`;
  }

  bind(tx: PostgresTransaction): PostgresScopedExecutor {
    return new PostgresScopedExecutor(
      {
        database: this.database,
        walletId: this.walletId,
        schema: this.schema,
        guc: this.guc,
        lockTimeoutMs: this.lockTimeoutMs,
        statementTimeoutMs: this.statementTimeoutMs,
      },
      tx,
    );
  }

  private async configure(tx: PostgresTransaction, write: boolean): Promise<void> {
    await tx.query('SELECT set_config($1, $2, true)', [this.guc, this.walletId]);
    if (write && this.lockTimeoutMs !== undefined) {
      await tx.query("SELECT set_config('lock_timeout', $1, true)", [`${this.lockTimeoutMs}ms`]);
    }
    if (this.statementTimeoutMs !== undefined) {
      await tx.query("SELECT set_config('statement_timeout', $1, true)", [
        `${this.statementTimeoutMs}ms`,
      ]);
    }
  }

  async runRead<T>(fn: Work<T>): Promise<T> {
    if (this.tx) return fn(this.tx);
    return this.database.transaction(
      async (tx) => {
        await this.configure(tx, false);
        return fn(tx);
      },
      { readOnly: true, isolationLevel: 'repeatable read' },
    );
  }

  async runWrite<T>(fn: Work<T>): Promise<T> {
    return this.tx ? fn(this.tx) : this.runWalletTransaction(fn);
  }

  async runWalletTransaction<T>(fn: Work<T>): Promise<T> {
    if (this.tx) throw new Error('Nested Wallet transactions are unsupported');
    try {
      // Each statement after the lock must see the previous writer's commit, even if
      // the connection defaults to repeatable read and set_config took an earlier snapshot.
      return await this.database.transaction(
        async (tx) => {
          await this.configure(tx, true);
          await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
            `coco:wallet:${this.schema}:${this.walletId}`,
          ]);
          try {
            return await fn(tx);
          } catch (error) {
            throw new RepositoryTransactionCallbackFailure(error);
          }
        },
        { isolationLevel: 'read committed' },
      );
    } catch (error) {
      const original = error instanceof RepositoryTransactionCallbackFailure ? error.cause : error;
      throw wrapPostgresTransactionError(this.database, original);
    }
  }
}
