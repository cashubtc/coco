import { Database } from 'bun:sqlite';
import { Amount } from '@cashu/cashu-ts';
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
  function storedOutput(id: string) {
    const row = wallet.tables.coco_cashu_mint_operations.find((row) => row.id === id)!;
    return JSON.parse(row.outputDataJson!).keep[0];
  }

  function originalOutput(id: string): string {
    return storedOutput(id).blindedMessage.B_;
  }

  function onlyReusableQuote() {
    database.run("DELETE FROM coco_cashu_mint_operations WHERE quoteId != 'reusable'");
    database.run("DELETE FROM coco_cashu_canonical_mint_quotes WHERE quoteId != 'reusable'");
    database.run('DELETE FROM coco_cashu_mint_quotes');
  }
  const archived = (h: BatchMintHarness) => h.repo.mintOperationRepository.listArchivedOutputs();
  const checked = (id: string) =>
    mint.requests.filter(
      ({ path, body }) =>
        path === '/v1/restore' &&
        (body as { outputs: { B_: string }[] }).outputs.some((o) => o.B_ === originalOutput(id)),
    );

  it('discards empty Restore results once and lets the caller choose a fresh draw', async () => {
    let h = await open(false);
    expect(await h.coco.ops.mint.get('init')).toBeNull();
    for (const id of ['pending-stale', 'pending-issued', 'pending-paid', 'executing'])
      expect((await h.coco.ops.mint.get(id))?.state).toBe('finalized');
    expect((await h.coco.ops.mint.get('pending-unpaid'))?.state).toBe('pending');
    expect((await h.coco.ops.mint.listByQuote(reusable)).map((op) => op.id)).toEqual(['finalized']);
    expect(await archived(h)).toEqual([]);
    expect(submissions()).toEqual([]);
    // A signature that appears after the empty result no longer has a targeted Restore.
    wallet.sign('sibling-b');
    mint.quotes.get('reusable')!.amountIssued += 8;
    h = await open(false);
    for (const id of ['sibling-a', 'sibling-b']) {
      expect(checked(id)).toHaveLength(1);
      expect(await h.coco.ops.mint.get(id)).toBeNull();
      expect(await h.coco.history.getHistoryEntryById('mint:' + id)).toBeNull();
    }
    expect((await h.repo.counterRepository.getCounter(mintUrl, mint.keysetId()))?.counter).toBe(9);
    const plan = await h.coco.ops.mint.prepare({ quote: reusable, amount: 4 });
    expect(plan.outputData.keep[0]!.blindedMessage.B_).not.toBe(originalOutput('sibling-a'));
    expect((await h.coco.ops.mint.execute(plan.id)).state).toBe('finalized');

    // The seed scan can still find the late signature within its gap limit.
    const before = (await h.coco.wallet.balances.total()).spendable;
    await h.coco.wallet.restore(mintUrl);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(before.toNumber() + 8);
    expect(await h.coco.ops.mint.get('sibling-b')).toBeNull();
  });

  it('restores a signed sibling before automatically claiming only the remaining four sats', async () => {
    onlyReusableQuote();
    database.run(
      "UPDATE coco_cashu_mint_operations SET state = 'executing' WHERE id = 'sibling-b'",
    );
    wallet.sign('sibling-b');
    mint.quotes.get('reusable')!.amountIssued += 8;
    const h = await open();
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(20);
    expect(await archived(h)).toEqual([]);
    expect(submissions()).toHaveLength(1);
    expect(submissions()).not.toContain(originalOutput('sibling-a'));
    expect(submissions()).not.toContain(originalOutput('sibling-b'));
    expect(
      (await h.coco.ops.mint.listByQuote(reusable)).map((op) => op.amount.toNumber()).sort(),
    ).toEqual([4, 8]);
    expect(mint.requests.indexOf(checked('sibling-b')[0]!)).toBeLessThan(
      mint.requests.findIndex((r) => r.path === '/v1/mint/bolt12'),
    );
    expect((await (await open()).coco.wallet.balances.total()).spendable.toNumber()).toBe(20);
    expect(checked('sibling-b')).toHaveLength(1);
  });

  function archiveWithoutHistory() {
    onlyReusableQuote();
    database.run("DELETE FROM coco_cashu_mint_operations WHERE id='finalized'");
    database.run('DELETE FROM coco_cashu_proofs');
    database.run(
      "UPDATE coco_cashu_canonical_mint_quotes SET amountIssued = '0' WHERE quoteId='reusable'",
    );
    wallet.sign('sibling-a');
  }

  it('refreshes an archived quote with no local issuance history before preparing a replacement', async () => {
    archiveWithoutHistory();
    const h = await open();
    const submit = mint.requests.findIndex(({ path }) => path === '/v1/mint/bolt12');
    // The successful post-Restore observation covers preparation. Execution still checks again.
    expect(
      mint.requests
        .slice(0, submit)
        .filter(({ path }) => path === '/v1/mint/quote/bolt12/reusable'),
    ).toHaveLength(2);
    expect(mint.quotes.get('reusable')!.amountIssued).toBe(20);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(20);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(0);
  });

  it('claims only 12 sats after restoring 8 when the first quote check returns 503', async () => {
    archiveWithoutHistory();
    mint.checkQuoteResponse = () => {
      mint.checkQuoteResponse = undefined;
      return Response.json({ error: 'unavailable' }, { status: 503 });
    };
    const h = await open();
    expect(await h.coco.ops.mint.listByQuote(reusable)).toMatchObject([
      { amount: Amount.from(12), state: 'finalized' },
    ]);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(20);
    expect(submissions()).toHaveLength(1);
    expect(checked('sibling-a')).toHaveLength(1);
  });

  it('leaves the quote free across restarts while the mint cannot confirm the restored draw', async () => {
    archiveWithoutHistory();
    mint.quoteCheckBehavior = 'unavailable';
    for (let session = 0; session < 2; session++) {
      const h = await open();
      expect(await archived(h)).toEqual([]);
      expect(await h.coco.ops.mint.listByQuote(reusable)).toEqual([]);
      expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(8);
      expect((await h.repo.counterRepository.getCounter(mintUrl, mint.keysetId()))?.counter).toBe(
        9,
      );
      expect(submissions()).toEqual([]);
      expect(checked('sibling-a')).toHaveLength(1);
    }

    mint.quoteCheckBehavior = 'ok';
    const h = await open();
    expect(await h.coco.ops.mint.listByQuote(reusable)).toMatchObject([
      { amount: Amount.from(12), state: 'finalized' },
    ]);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(20);
    expect(submissions()).toHaveLength(1);
    expect(checked('sibling-a')).toHaveLength(1);
  });

  async function seedIssuedBatch() {
    onlyReusableQuote();
    const db = new SqliteDb({ database });
    await ensureSchemaUpTo(db, '049_archive_mint_outputs');
    const repo = new SqlStorageRepositories({ database: db });
    const quote = await repo.mintQuoteRepository.getMintQuoteById(reusable);
    if (quote?.method !== 'bolt12') throw new Error('Missing fixture quote');
    const other = mint.addQuote({
      quote: 'other',
      method: 'bolt12',
      unit: 'sat',
      amountPaid: 4,
      amountIssued: 4,
      pubkey: quote.pubkey,
    });
    await repo.mintQuoteRepository.upsertMintQuote({
      ...quote,
      quote: 'other',
      quoteId: 'other',
      request: other.request,
      amountPaid: Amount.from(4),
      amountIssued: Amount.zero(),
    });
    // The old batch drew 4 sats from each member into one 8-sat output.
    database.exec(`
      INSERT INTO coco_cashu_batch_mint_operations(id,mintUrl,method,unit,state,createdAt,updatedAt,outputDataJson)
        SELECT 'batch',mintUrl,method,unit,'executing',createdAt,updatedAt,outputDataJson
        FROM coco_cashu_mint_operations WHERE id='sibling-b';
      DELETE FROM coco_cashu_mint_operations WHERE id='sibling-b';
      INSERT INTO coco_cashu_batch_mint_members(operationId,ordinal,mintUrl,quoteId,amount,request,pubkey)
        SELECT 'batch',CASE quoteId WHEN 'reusable' THEN 0 ELSE 1 END,mintUrl,quoteId,'4',request,pubkey
        FROM coco_cashu_canonical_mint_quotes;
    `);
    wallet.sign('sibling-b');
    mint.quotes.get('reusable')!.amountIssued += 4;
  }

  it('recovers the exact uncontested batch even if a member quote is missing', async () => {
    await seedIssuedBatch();
    database.run("DELETE FROM coco_cashu_mint_operations WHERE id='sibling-a'");
    database.run("DELETE FROM coco_cashu_canonical_mint_quotes WHERE quoteId='other'");
    mint.batchBehaviors.push({ code: 11003 });
    const h = await open(false);
    expect(await archived(h)).toEqual([]);
    expect((await h.coco.ops.mint.batch.get('batch'))?.state).toBe('finalized');
    expect(mint.batchRequests).toHaveLength(1);
    expect(mint.batchRequests[0]?.quotes).toEqual(['reusable', 'other']);
    expect(checked('sibling-b')).toHaveLength(1);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(16);
  });

  it('imports an overlapping batch once as a single output set and never replays either request', async () => {
    await seedIssuedBatch();
    const h = await open(false);
    expect(await h.coco.ops.mint.batch.get('batch')).toBeNull();
    expect(await h.coco.ops.mint.get('sibling-a')).toBeNull();
    expect(database.query('SELECT * FROM coco_cashu_batch_mint_members').all()).toEqual([]);
    expect(mint.batchRequests).toEqual([]);
    expect(submissions()).toEqual([]);
    expect(checked('sibling-b')).toHaveLength(1);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(16);
    expect(await h.coco.ops.mint.batch.listInFlight()).toHaveLength(0);
    expect(await archived(h)).toEqual([]);
  });

  it('keeps a partially restored plan until every signature is available and unspent', async () => {
    onlyReusableQuote();
    // Use two separately allocated positions from the fixture for one 16-sat draw.
    const ids = ['sibling-b', 'pending-paid'];
    database.run(
      "UPDATE coco_cashu_mint_operations SET amount='16', outputDataJson=? WHERE id='sibling-b'",
      [JSON.stringify({ keep: ids.map(storedOutput), send: [] })],
    );
    for (const id of ids) wallet.sign(id);
    const remote = mint.quotes.get('reusable')!;
    remote.amountIssued = remote.amountPaid = 24;
    mint.restoreBehavior = 'partial';
    let h = await open(false);
    expect((await archived(h)).map(({ id }) => id)).toEqual(['sibling-b']);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(8);
    mint.restoreBehavior = 'all';
    mint.restoredProofState = 'PENDING';
    h = await open(false);
    expect(await archived(h)).toHaveLength(1);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(8);
    mint.restoredProofState = 'UNSPENT';
    h = await open(false);
    expect(await archived(h)).toEqual([]);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(24);
    expect(submissions()).toEqual([]);
  });

  it('rolls archive deletion back with a failed proof write and retries once on restart', async () => {
    onlyReusableQuote();
    wallet.sign('sibling-b');
    mint.quotes.get('reusable')!.amountIssued += 8;
    await ensureSchemaUpTo(new SqliteDb({ database }), '049_archive_mint_outputs');
    database.exec(`CREATE TRIGGER reject_proofs BEFORE INSERT ON coco_cashu_proofs
      BEGIN SELECT RAISE(ABORT, 'storage failure'); END;`);
    let h = await open(false);
    expect((await archived(h)).map((row) => row.id)).toEqual(['sibling-b']);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(8);
    database.run('DROP TRIGGER reject_proofs');
    h = await open(false);
    expect(await archived(h)).toEqual([]);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(16);
    expect(checked('sibling-a')).toHaveLength(1);
    expect(checked('sibling-b')).toHaveLength(2);
  });

  it('recovers a lone pending reusable request at zero balance under its original ID', async () => {
    database.run("DELETE FROM coco_cashu_mint_operations WHERE id='sibling-a'");
    wallet.sign('sibling-b');
    const remote = mint.quotes.get('reusable')!;
    remote.amountPaid = remote.amountIssued = 16;
    const h = await open(false);
    expect((await h.coco.ops.mint.get('sibling-b'))?.state).toBe('finalized');
    expect(await h.repo.proofRepository.getProofsByOperationId(mintUrl, 'sibling-b')).toHaveLength(
      1,
    );
    expect(submissions()).toEqual([]);
    expect(await archived(h)).toEqual([]);
  });

  it('recovers a missing invoice without requiring a canonical reusable quote to restore archived proofs', async () => {
    database.run(
      "DELETE FROM coco_cashu_canonical_mint_quotes WHERE quoteId IN ('paid', 'reusable')",
    );
    wallet.sign('sibling-a');
    const h = await open(false);
    expect((await h.coco.ops.mint.get('pending-paid'))?.state).toBe('finalized');
    expect(await h.coco.quotes.mint.get(reusable)).toBeNull();
    expect(await archived(h)).toEqual([]);
    expect(checked('sibling-a')).toHaveLength(1);
    expect(submissions()).toEqual([]);
  });

  it('retains the archive for untrusted mints and rechecks trust before each request', async () => {
    database.run("DELETE FROM coco_cashu_mint_operations WHERE quoteId != 'reusable'");
    database.run('UPDATE coco_cashu_mints SET trusted = 0');
    let h = await open(false);
    expect(mint.requests).toHaveLength(0);
    expect(await archived(h)).toHaveLength(2);
    database.run('UPDATE coco_cashu_mints SET trusted = 1');
    mint.restoreResponse = (response) => {
      database.run('UPDATE coco_cashu_mints SET trusted = 0');
      return response;
    };
    h = await open(false);
    expect(mint.requests.filter(({ path }) => path === '/v1/restore')).toHaveLength(1);
    expect(await archived(h)).toHaveLength(2);
    expect(submissions()).toEqual([]);
  });

  it('retries unavailable and malformed Restore responses on startup without submitting archived plans', async () => {
    database.run("DELETE FROM coco_cashu_mint_operations WHERE quoteId != 'reusable'");
    wallet.sign('sibling-a');
    mint.quotes.get('reusable')!.amountIssued += 8;
    mint.restoreBehavior = 'unavailable';
    let h = await open(false);
    expect(await archived(h)).toHaveLength(2);
    mint.restoreBehavior = 'all';
    mint.restoreResponse = ({ outputs }) => ({ outputs, signatures: [] });
    h = await open(false);
    expect(await archived(h)).toHaveLength(1);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(8);
    mint.restoreResponse = undefined;
    h = await open(false);
    expect(await archived(h)).toEqual([]);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(16);
    expect(submissions()).toEqual([]);
  });
});
