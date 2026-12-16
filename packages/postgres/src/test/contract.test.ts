import { expect, it } from 'bun:test';
import { PostgresRepositories, PostgresStorage, type PostgresMigrationMode } from '../index.ts';
import { runContracts } from './contracts.ts';
import { describePostgres, useSchema } from './harness.ts';

describePostgres('Bun.SQL contracts', () => runContracts('Bun.SQL'));

describePostgres('PostgreSQL storage options', () => {
  const suite = useSchema('Bun.SQL');

  it('rejects invalid options before attempting any SQL', () => {
    const database = suite.admin;
    for (const invalid of [
      { schema: 'schema.name' },
      { guc: 'wallet' },
      { lockTimeoutMs: 0 },
      { statementTimeoutMs: 1.5 },
      { migrations: 'unknown' as PostgresMigrationMode },
    ]) {
      expect(() => new PostgresStorage({ database, ...invalid })).toThrow(TypeError);
      expect(() => new PostgresRepositories({ database, ...invalid })).toThrow(TypeError);
    }
    expect(() => new PostgresStorage({ database, runtimeRole: 'bad role' })).toThrow(TypeError);
    expect(() => new PostgresRepositories({ database, walletId: ' ' })).toThrow(TypeError);
    const storage = new PostgresStorage({ database });
    expect(() => storage.forWallet('')).toThrow(TypeError);
    expect(() => storage.forWallet('a', { lockTimeoutMs: -1 })).toThrow(TypeError);
  });

  it('skips setup on request, verifies existing installations and migrates automatically by default', async () => {
    const options = { database: suite.admin, schema: suite.schema, guc: 'test.wallet' };
    const storage = new PostgresStorage({ ...options, migrations: 'verify' });
    await storage.forWallet('a', { migrations: 'skip' }).init();
    await expect(storage.forWallet('a').init()).rejects.toThrow('has not been migrated');
    const repositories = new PostgresRepositories(options);
    await repositories.init();
    await storage.verify();
    await storage.forWallet('a', { migrations: 'auto' }).init();
    await storage.forWallet('a').init();
    await storage.migrate();
    await repositories.counterRepository.setCounter('https://mint.test', 'key', 1);
    expect(
      (await storage.forWallet().counterRepository.getCounter('https://mint.test', 'key'))?.counter,
    ).toBe(1);
  });
});
