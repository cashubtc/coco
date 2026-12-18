import { SQL } from 'bun';
import type { PostgresDatabase, PostgresTransaction, PostgresValue } from '../database.ts';
import { transactionOptions } from './transactionOptions.ts';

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
