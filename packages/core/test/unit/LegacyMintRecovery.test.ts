import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { v2MintWallet } from '../../../adapter-tests/src/fixtures/v2MintWallet.ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { ensureSchemaUpTo } from '../../../sql-storage/src/schema.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { createBatchMintHarness, type BatchMintHarness } from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';

const mintUrl = 'https://mint.test';
const reusable = { mintUrl, method: 'bolt12' as const, quoteId: 'reusable' };

describe('Upgrading outstanding v2 Mint Operations', () => {
  let wallet: ReturnType<typeof v2MintWallet>;
  let database: Database;
  let mint: FakeBatchMint;
  let harness: BatchMintHarness | undefined;

  beforeEach(async () => {
    database = new Database(':memory:');
    const db = new SqliteDb({ database });
    await ensureSchemaUpTo(db, '038_keypair_derivation_allocations');
    wallet = v2MintWallet();
    for (const [table, rows] of Object.entries(wallet.tables)) {
      for (const row of rows) {
        const columns = Object.keys(row);
        await db.run(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
          Object.values(row).map((value) => (typeof value === 'boolean' ? Number(value) : value)),
        );
      }
    }
    mint = new FakeBatchMint(mintUrl);
    mint.install();
    for (const row of wallet.tables.coco_cashu_canonical_mint_quotes) {
      const remote = mint.addQuote({
        quote: row.quoteId,
        method: row.method === 'bolt12' ? 'bolt12' : 'bolt11',
        unit: row.unit,
        amount: row.amount == null ? undefined : Number(row.amount),
        amountPaid: Number(row.amountPaid),
        amountIssued: row.quoteId === 'stale-paid' ? 8 : Number(row.amountIssued),
        pubkey: row.pubkey ?? undefined,
      });
      remote.request = row.request;
      if (row.expiry != null) remote.expiry = row.expiry;
    }
  });

  afterEach(async () => {
    await harness?.dispose();
    harness = undefined;
    mint.uninstall();
    database.close();
  });

  const open = async (autoClaimMintQuotes = true) => {
    if (harness) {
      await harness.dispose();
      const snapshot = database.serialize();
      database.close();
      database = Database.deserialize(snapshot);
    }
    for (const [output, signature] of wallet.signed) mint.signed.set(output, signature);
    const repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
    harness = await createBatchMintHarness({
      repo,
      seed: wallet.seed,
      mint,
      processors: { mintOperationProcessor: { autoClaimMintQuotes, processIntervalMs: 5 } },
    });
    await harness.coco.waitForMintOperationProcessor();
    return harness;
  };

  const submissions = () =>
    mint.requests
      .filter(({ path }) => path === '/v1/mint/bolt12')
      .map(({ body }) => (body as { outputs: Array<{ B_: string }> }).outputs[0]!.B_);
  function originalOutput(id: string): string {
    const row = wallet.tables.coco_cashu_mint_operations.find((row) => row.id === id)!;
    return JSON.parse(row.outputDataJson!).keep[0].blindedMessage.B_;
  }

  it.each([true, false])(
    'keeps the residual 4 for the second 8-sat plan across restart with automatic claiming %s',
    async (auto) => {
      let h = await open(auto);
      expect(await h.coco.ops.mint.get('init')).toBeNull();
      for (const id of [
        'pending-stale',
        'pending-issued',
        'pending-paid',
        'executing',
        'sibling-a',
      ])
        expect((await h.coco.ops.mint.get(id))?.state).toBe('finalized');
      expect((await h.coco.ops.mint.get('pending-unpaid'))?.state).toBe('pending');
      expect((await h.coco.ops.mint.get('sibling-b'))?.state).toBe('pending');
      expect(submissions()).toEqual([originalOutput('sibling-a')]);
      h = await open(auto);
      expect(await h.repo.mintQuoteRepository.getMintQuoteReservation(reusable)).toBeNull();
      await expect(h.coco.ops.mint.prepare({ quote: reusable, amount: 4 })).rejects.toMatchObject({
        reason: 'quote_busy',
      });
      expect(submissions()).toHaveLength(1);
      mint.quotes.get('reusable')!.amountPaid += 4;
      await h.coco.quotes.mint.refresh(reusable);
      if (!auto) await h.coco.ops.mint.recovery.run();
      await h.coco.waitForMintOperationProcessor();
      expect((await h.coco.ops.mint.get('sibling-b'))?.state).toBe('finalized');
      expect(submissions()).toEqual([originalOutput('sibling-a'), originalOutput('sibling-b')]);
      expect((await h.coco.ops.mint.listByQuote(reusable)).map((op) => op.id).sort()).toEqual([
        'finalized',
        'sibling-a',
        'sibling-b',
      ]);
      expect((await h.repo.counterRepository.getCounter(mintUrl, mint.keysetId()))?.counter).toBe(
        9,
      );
    },
  );

  it('settles signed plans even when an earlier request cannot be funded', async () => {
    wallet.sign('sibling-b');
    mint.quotes.get('reusable')!.amountIssued += 8;
    const h = await open();
    expect((await h.coco.ops.mint.get('sibling-b'))?.state).toBe('finalized');
    expect((await h.coco.ops.mint.get('sibling-a'))?.state).toBe('pending');
    expect(await h.repo.proofRepository.getProofsByOperationId(mintUrl, 'sibling-b')).toHaveLength(
      1,
    );
    expect(submissions()).toEqual([]);
    await expect(h.coco.ops.mint.prepare({ quote: reusable, amount: 4 })).rejects.toMatchObject({
      reason: 'quote_busy',
    });
    expect((await h.repo.counterRepository.getCounter(mintUrl, mint.keysetId()))?.counter).toBe(9);
  });

  it('prioritizes an executing request over an older pending plan', async () => {
    database.run(
      "UPDATE coco_cashu_mint_operations SET state = 'executing' WHERE id = 'sibling-b'",
    );
    const h = await open(false);
    expect((await h.coco.ops.mint.get('sibling-b'))?.state).toBe('finalized');
    expect((await h.coco.ops.mint.get('sibling-a'))?.state).toBe('pending');
    expect(submissions()).toEqual([originalOutput('sibling-b')]);
    await expect(h.coco.ops.mint.prepare({ quote: reusable, amount: 4 })).rejects.toMatchObject({
      reason: 'quote_busy',
    });
  });

  it('reconstructs a missing invoice but waits for a canonical reusable quote', async () => {
    database.run(
      "DELETE FROM coco_cashu_canonical_mint_quotes WHERE quoteId IN ('paid', 'reusable')",
    );
    const h = await open(false);
    expect((await h.coco.ops.mint.get('pending-paid'))?.state).toBe('finalized');
    expect((await h.coco.ops.mint.get('sibling-a'))?.state).toBe('pending');
    expect(await h.coco.quotes.mint.get(reusable)).toBeNull();
    expect(submissions()).toEqual([]);
    await h.persist('reusable');
    await expect(h.coco.ops.mint.prepare({ quote: reusable, amount: 4 })).rejects.toMatchObject({
      reason: 'quote_busy',
    });
    await h.coco.ops.mint.recovery.run();
    expect(submissions()).toEqual([originalOutput('sibling-a')]);
  });

  it('leaves old requests intact without contacting an untrusted mint', async () => {
    database.run('UPDATE coco_cashu_mints SET trusted = 0');
    const h = await open();
    expect(mint.requests).toHaveLength(0);
    expect((await h.coco.ops.mint.get('sibling-a'))?.state).toBe('pending');
    expect((await h.coco.ops.mint.get('pending-stale'))?.state).toBe('pending');
    expect((await h.coco.ops.mint.get('executing'))?.state).toBe('executing');
    expect((await h.repo.counterRepository.getCounter(mintUrl, mint.keysetId()))?.counter).toBe(9);
  });

  it('stops restoring old plans when the mint loses trust during the first Restore', async () => {
    database.run("DELETE FROM coco_cashu_mint_operations WHERE quoteId IS NOT 'reusable'");
    mint.restoreResponse = (response) => {
      database.run('UPDATE coco_cashu_mints SET trusted = 0');
      return response;
    };
    const h = await open(false);
    expect(mint.requests.filter(({ path }) => path === '/v1/restore')).toHaveLength(1);
    expect(submissions()).toEqual([]);
    expect((await h.coco.ops.mint.get('sibling-a'))?.state).toBe('pending');
    expect((await h.coco.ops.mint.get('sibling-b'))?.state).toBe('pending');
    expect(await h.repo.mintQuoteRepository.getMintQuoteReservation(reusable)).toBeNull();
  });

  it('retains the original pending rows through unavailable Restore, including explicit checks', async () => {
    mint.restoreBehavior = 'unavailable';
    const h = await open(false);
    await h.coco.ops.mint.checkPayment('pending-stale');
    await h.coco.ops.mint.execute('sibling-a');
    expect((await h.coco.ops.mint.get('pending-stale'))?.state).toBe('pending');
    expect((await h.coco.ops.mint.get('sibling-a'))?.state).toBe('pending');
    expect(submissions()).toEqual([]);
    mint.restoreBehavior = 'all';
    await h.coco.ops.mint.recovery.run();
    expect((await h.coco.ops.mint.get('pending-stale'))?.state).toBe('finalized');
    expect(submissions()).toEqual([originalOutput('sibling-a')]);
  });
});
