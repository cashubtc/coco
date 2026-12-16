import pg from 'pg';
import type { PostgresDatabase, PostgresTransaction, PostgresValue } from '../database.ts';
import { transactionOptions } from './transactionOptions.ts';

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
