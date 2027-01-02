import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { createBatchMintHarness, ownedKey } from '../fixtures/BatchMintHarness.ts';

it('batch-checks only free reusable quotes after reopening SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coco-quote-startup-'));
  const path = join(dir, 'wallet.sqlite');
  let database = new Database(path);
  const repositories = () => new SqlStorageRepositories({ database: new SqliteDb({ database }) });
  let session = await createBatchMintHarness({ repo: repositories() });
  const { mint } = session;
  const { mintUrl } = mint;
  const method = 'onchain';
  try {
    for (const quote of ['a', 'pending', 'b', 'reserved', 'other'])
      await session.quote({ quote, method, amountPaid: 8, pubkey: ownedKey.publicKeyHex });
    const pending = await session.coco.ops.mint.prepare({
      quote: { mintUrl, method, quoteId: 'pending' },
      amount: 8,
    });
    mint.batchBehaviors.push('network', 'network');
    const reserved = await session.coco.ops.mint.batch.execute({
      mintUrl,
      method,
      members: [{ quoteId: 'reserved' }, { quoteId: 'other' }],
    });
    await session.dispose();
    database.close();
    database = new Database(path);
    const start = mint.requests.length;
    session = await createBatchMintHarness({
      repo: repositories(),
      mint,
      processors: { mintOperationProcessor: { processIntervalMs: 5 } },
    });
    await session.coco.waitForMintOperationProcessor();
    const checks = mint.requests.slice(start).filter((r) => r.path.startsWith('/v1/mint/quote/'));
    const ids = mint.batchRequests.find((r) => r.quotes.includes('a'))!.quotes;
    expect([...ids].sort()).toEqual(['a', 'b']);
    expect(checks).toEqual([
      // Startup recovery observes the pending owner, then standalone execution rechecks it.
      { path: '/v1/mint/quote/onchain/pending', body: undefined },
      { path: '/v1/mint/quote/onchain/pending', body: undefined },
      { path: '/v1/mint/quote/onchain/check', body: { quotes: ids } },
    ]);
    expect((await session.coco.ops.mint.get(pending.id))?.state).toBe('finalized');
    expect((await session.coco.ops.mint.batch.get(reserved.id))?.state).toBe('executing');
    expect((await session.coco.wallet.balances.total()).spendable.toNumber()).toBe(24);
  } finally {
    await session.dispose();
    session.uninstall();
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('claims only the canonical quote when a wallet also contains a paid alpha quote', async () => {
  const database = new Database(':memory:');
  const repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
  let session = await createBatchMintHarness({ repo });
  const { mint } = session;
  const { mintUrl } = mint;
  try {
    await session.quote({ method: 'bolt11', quote: 'canonical', amount: 8, amountPaid: 8 });
    await session.dispose();

    const alpha = mint.addQuote({
      method: 'bolt11',
      quote: 'alpha',
      amount: 8,
      amountPaid: 8,
      unit: 'sat',
    });
    database.run(
      `INSERT INTO coco_cashu_mint_quotes (mintUrl, quote, state, request, amount, unit, expiry)
       VALUES (?, ?, 'PAID', ?, '8', 'sat', ?)`,
      [mintUrl, alpha.quote, alpha.request, alpha.expiry],
    );

    session = await createBatchMintHarness({
      repo,
      mint,
      processors: { mintOperationProcessor: { processIntervalMs: 1 } },
    });
    const { coco } = session;
    await coco.waitForMintOperationProcessor();
    expect(await coco.quotes.mint.get({ mintUrl, quoteId: alpha.quote })).toBeNull();
    expect(alpha.amountIssued).toBe(0);
    expect(await coco.ops.mint.listByQuote({ mintUrl, quoteId: 'canonical' })).toMatchObject([
      { state: 'finalized' },
    ]);
  } finally {
    await session.dispose();
    session.uninstall();
    database.close();
  }
});
