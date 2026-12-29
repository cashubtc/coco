import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { createBatchMintHarness } from '../fixtures/BatchMintHarness.ts';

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
