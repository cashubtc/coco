import { RepositoryTransactionConflictError } from '@cashu/coco-core/adapter';

/** Values accepted by positional PostgreSQL parameters ($1, $2, ...). */
export type PostgresValue = string | number | bigint | boolean | Uint8Array | null;

/** Returned rows and the number of rows selected or affected. */
export interface PostgresQueryResult<Row = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount: number;
}

/** Execute statements on the connection held for the duration of a transaction. */
export interface PostgresTransaction {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly PostgresValue[],
  ): Promise<PostgresQueryResult<Row>>;
}

/** Transaction characteristics to apply before the first query. */
export interface PostgresTransactionOptions {
  readonly readOnly?: boolean;
  readonly isolationLevel?: 'read committed' | 'repeatable read' | 'serializable';
}

/** The host supplies the driver and owns its connection pool. */
export interface PostgresDatabase extends PostgresTransaction {
  /** Commit on success, roll back on rejection and propagate the original error. */
  transaction<T>(
    fn: (tx: PostgresTransaction) => Promise<T>,
    options?: PostgresTransactionOptions,
  ): Promise<T>;
  /** Extract a SQLSTATE from a driver-specific error, if available. */
  getSqlState?(error: unknown): string | undefined;
}

function sqlState(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9A-Z]{5}$/i.test(value)
    ? value.toUpperCase()
    : undefined;
}

export function resolveSqlState(database: PostgresDatabase, error: unknown): string | undefined {
  const state = sqlState(database.getSqlState?.(error));
  if (state) return state;

  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    const record = error as Record<string, unknown>;
    for (const key of ['code', 'sqlState', 'sqlstate', 'errno']) {
      const candidate = sqlState(record[key]);
      if (candidate) return candidate;
    }
    error = record.cause;
  }
  return undefined;
}

/** Only retry known contention. A connection failure can leave commit in doubt. */
export function isPostgresTransactionConflict(database: PostgresDatabase, error: unknown): boolean {
  const state = resolveSqlState(database, error);
  return state === '40001' || state === '40P01' || state === '55P03';
}

export function wrapPostgresTransactionError(database: PostgresDatabase, error: unknown): unknown {
  if (error instanceof RepositoryTransactionConflictError) return error;
  return isPostgresTransactionConflict(database, error)
    ? new RepositoryTransactionConflictError(undefined, error)
    : error;
}
