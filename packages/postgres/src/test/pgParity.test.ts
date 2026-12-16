import { expect, it } from 'bun:test';
import { PostgresRepositories } from '../index.ts';
import { quoteIdent } from '../scope.ts';
import { runContracts } from './contracts.ts';
import { describePostgres, useSchema } from './harness.ts';
import { runWalletIsolation } from './walletIsolation.ts';

describePostgres('pg.Pool contracts', () => runContracts('pg.Pool'));
describePostgres('pg.Pool wallet RLS', () => runWalletIsolation('pg.Pool'));

describePostgres('pg.Pool driver results', () => {
  const suite = useSchema('pg.Pool');
  it('normalizes int8 strings and returns a usable connection after a failed statement', async () => {
    const { schema, database } = suite;
    const wallet = new PostgresRepositories({ database, schema });
    await wallet.init();
    const mint = 'https://mint.test';
    const value = Number.MAX_SAFE_INTEGER;
    await wallet.counterRepository.setCounter(mint, 'key', value);
    const table = `${quoteIdent(schema)}.coco_cashu_counters`;
    const failure = await database
      .transaction(async (tx) => {
        await tx.query('SELECT set_config($1,$2,true)', [wallet.guc, wallet.walletId]);
        const { rows } = await tx.query(`SELECT counter FROM ${table}`);
        expect(rows[0]?.counter).toBe(String(value));
        expect((await tx.query(`DELETE FROM ${table}`)).rowCount).toBe(1);
        expect((await tx.query(`DELETE FROM ${table}`)).rowCount).toBe(0);
        await tx.query('SELECT 1 / 0');
      })
      .catch((error) => error);
    expect(database.getSqlState?.(failure)).toBe('22012');
    expect((await wallet.counterRepository.getCounter(mint, 'key'))?.counter).toBe(value);
  });
});
