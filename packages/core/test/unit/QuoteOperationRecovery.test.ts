import { Amount } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote.ts';
import { beginMintExecution } from '../../operations/mint/MintTransitions.ts';
import { scheduleMintSwapRetry } from '../../operations/mintSwap/MintSwapValidation.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import { mintSwapFixtures } from '../fixtures/MintSwap.ts';

const mintUrl = 'https://batch-mint.test';
const ref = (quoteId: string) => ({ mintUrl, method: 'bolt11' as const, quoteId });
const check = '/v1/mint/quote/bolt11/check';

describe.each(['memory', 'sqlite'] as const)('Quote-backed operation recovery (%s)', (adapter) => {
  let h: BatchMintHarness;
  let database: Database | undefined;
  let directory: string | undefined;
  function openDatabase() {
    directory ??= mkdtempSync(join(tmpdir(), 'coco-quote-recovery-'));
    database = new Database(join(directory, 'wallet.sqlite'));
    return new SqlStorageRepositories({ database: new SqliteDb({ database }) });
  }

  beforeEach(async () => {
    const repo = adapter === 'sqlite' ? openDatabase() : undefined;
    h = await createBatchMintHarness({ repo });
    h.mint.requests.length = 0;
  });

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
    database?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const paths = () => h.mint.requests.map(({ path }) => path);
  const fixed = (quote: string, amountPaid = 0) =>
    h.quote({ quote, method: 'bolt11', amount: 8, amountPaid });
  const prepare = (id: string) => h.coco.ops.mint.prepare({ quote: ref(id), amount: 8 });
  const authorize = async (operationId: string) => {
    const now = Date.now();
    const result = await new RepositoryCoreTransactionRunner(h.repo).run((tx) =>
      tx.perform(beginMintExecution, { operationId, now }),
    );
    expect(result.operation.state).toBe('executing');
  };

  it('restores a lost pre-swap response and resumes authorized Mint issuance after reopening', async () => {
    await fixed('fund', 8);
    await h.coco.ops.mint.execute(await prepare('fund'));
    const remote = {
      quote: 'melt',
      request: 'invoice',
      amount: 3,
      fee_reserve: 0,
      unit: 'sat',
      expiry: 9_999_999_999,
      state: 'UNPAID' as const,
      payment_preimage: null,
    };
    const quote = meltQuoteFromBolt11Response(mintUrl, {
      ...remote,
      amount: Amount.from(remote.amount),
      fee_reserve: Amount.zero(),
    });
    await h.repo.meltQuoteRepository.upsertMeltQuote(quote);
    const melt = await h.coco.ops.melt.prepare({ quote });
    expect(melt.needsSwap).toBe(true);
    h.mint.droppedSwapResponses = 1;
    await expect(h.coco.ops.melt.execute(melt)).rejects.toThrow();
    expect((await h.coco.ops.melt.get(melt.id))?.state).toBe('executing');
    await fixed('resume', 8);
    const mint = await prepare('resume');
    await authorize(mint.id);
    await h.dispose();
    database?.close();

    const serve = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (path === '/v1/melt/quote/bolt11/melt') return Response.json(remote);
      return serve(input, init);
    }) as typeof fetch;
    h = await createBatchMintHarness({
      repo: adapter === 'sqlite' ? openDatabase() : h.repo,
      mint: h.mint,
    });
    expect((await h.coco.ops.melt.get(melt.id))?.state).toBe('rolled_back');
    expect(await h.coco.ops.mint.get(mint.id)).toMatchObject({
      state: 'finalized',
      outputData: mint.outputData,
    });
    expect(requests).toEqual([
      '/v1/melt/quote/bolt11/melt',
      '/v1/checkstate',
      '/v1/restore',
      '/v1/checkstate',
      '/v1/mint/quote/bolt11/resume',
      '/v1/mint/bolt11',
    ]);
    const available = await h.repo.proofRepository.getAvailableProofs(mintUrl);
    expect(Amount.sum(available.map((proof) => proof.amount))).toEqual(Amount.from(16));
  });

  it('cleans up legacy init records without any remote work', async () => {
    const base = {
      mintUrl,
      method: 'bolt11' as const,
      unit: 'sat',
      createdAt: 1,
      updatedAt: 1,
      state: 'init' as const,
    };
    await h.repo.mintOperationRepository.create({
      ...base,
      id: 'init-mint',
      methodData: {},
      amount: Amount.from(8),
      quoteId: 'legacy',
    });
    await h.repo.meltOperationRepository.create({
      ...base,
      id: 'init-melt',
      methodData: { invoice: 'invoice' },
    });
    await h.coco.reconcile({ mode: 'repair' });
    expect(await h.coco.ops.mint.get('init-mint')).toBeNull();
    expect(await h.coco.ops.melt.get('init-melt')).toBeNull();
    expect(paths()).toEqual([]);
  });

  it('only polls in the full pass, batching each identity once and advancing even unchanged paid intents', async () => {
    const paidWhileAway = await fixed('away');
    const away = await prepare('away');
    await fixed('unchanged', 8);
    const unchanged = await prepare('unchanged');
    const unowned = await fixed('unowned');
    await fixed('waiting');
    const updated: string[] = [];
    h.coco.on('mint-quote:updated', ({ quoteId }) => {
      updated.push(quoteId);
    });
    paidWhileAway.amountPaid = unowned.amountPaid = 8;

    await h.coco.reconcile({ mode: 'repair' });
    expect(paths()).toEqual([]);
    expect(await h.coco.ops.mint.listPending()).toHaveLength(2);

    await h.coco.reconcile();
    const batches = h.mint.requests
      .filter(({ path }) => path === check)
      .map(({ body }) => (body as { quotes: string[] }).quotes);
    expect(batches.map((batch) => batch.length)).toEqual([3, 1]);
    expect(batches.flat().sort()).toEqual(['away', 'unchanged', 'unowned', 'waiting']);
    expect(paths().filter((path) => path.startsWith('/v1/mint/quote/'))).toEqual([check, check]);
    expect(updated.sort()).toEqual(['away', 'unowned']);
    for (const op of [away, unchanged]) {
      expect((await h.coco.ops.mint.get(op.id))?.state).toBe('finalized');
    }
    expect(await h.coco.ops.mint.listByQuote(ref('unowned'))).toEqual([]);
    expect((await h.coco.quotes.mint.get(ref('unowned')))?.amountPaid).toEqual(Amount.from(8));
    expect((await h.coco.ops.mint.execute(await prepare('unowned'))).state).toBe('finalized');
  });

  it('retries a rejected singleton batch once and never retries a failed single check', async () => {
    const remote = await fixed('single');
    const op = await prepare('single');
    remote.amountPaid = 8;
    const serve = globalThis.fetch;
    const attempts: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      attempts.push(path);
      if (path === check || path.endsWith('/missing')) {
        return Response.json({ error: 'unavailable' }, { status: 404 });
      }
      return serve(input, init);
    }) as typeof fetch;
    await h.coco.reconcile();
    expect(attempts).toEqual([check, '/v1/mint/quote/bolt11/single', '/v1/mint/bolt11']);
    expect((await h.coco.ops.mint.get(op.id))?.state).toBe('finalized');
    await fixed('missing');
    attempts.length = 0;
    await h.coco.reconcile();
    expect(attempts).toEqual(['/v1/mint/quote/bolt11/single', '/v1/mint/quote/bolt11/missing']);
  });

  it('only advances intents discovered before polling a reusable quote', async () => {
    const remote = await h.quote({
      quote: 'offer',
      method: 'bolt12',
      amountPaid: 0,
      pubkey: ownedKey.publicKeyHex,
    });
    const quote = { mintUrl, method: 'bolt12' as const, quoteId: 'offer' };
    const first = await h.coco.ops.mint.prepare({ quote, amount: 2 });
    const serve = globalThis.fetch;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    globalThis.fetch = (async (input, init) => {
      if (new URL(String(input)).pathname === '/v1/mint/quote/bolt12/check') {
        started.resolve();
        await resume.promise;
      }
      return serve(input, init);
    }) as typeof fetch;

    const pass = h.coco.reconcile();
    await started.promise;
    remote.amountPaid = 8;
    const late = await h.coco.ops.mint.prepare({ quote, amount: 3 }).finally(resume.resolve);
    await pass;
    expect((await h.coco.ops.mint.get(first.id))?.state).toBe('finalized');
    expect((await h.coco.ops.mint.get(late.id))?.state).toBe('pending');
    expect(remote.amountIssued).toBe(2);
    await h.coco.reconcile();
    expect((await h.coco.ops.mint.get(late.id))?.state).toBe('finalized');
    expect(remote.amountIssued).toBe(5);
  });

  it('leaves automatic claiming of an unowned payment to the enabled processor', async () => {
    await h.dispose();
    h = await createBatchMintHarness({
      repo: h.repo,
      mint: h.mint,
      processors: { mintOperationProcessor: { processIntervalMs: 1 } },
    });
    await h.coco.waitForMintOperationProcessor();
    (await fixed('auto')).amountPaid = 8;
    await h.coco.reconcile();
    await h.coco.waitForMintOperationProcessor();
    expect(await h.coco.ops.mint.listByQuote(ref('auto'))).toMatchObject([{ state: 'finalized' }]);
    expect(paths()).toEqual([check, '/v1/mint/bolt11']);
  });

  it('observes zero-balance reusable quotes past expiry, grouped by method', async () => {
    for (const method of ['bolt12', 'onchain'] as const) {
      const remote = await h.quote({
        quote: method,
        method,
        amountPaid: 0,
        pubkey: ownedKey.publicKeyHex,
      });
      remote.expiry = 1;
      await h.persist(method);
      remote.amountPaid = 12;
    }
    await h.coco.reconcile({ mode: 'repair' });
    expect(paths()).toEqual([]);
    await h.coco.reconcile();
    expect(paths().sort()).toEqual(['/v1/mint/quote/bolt12/check', '/v1/mint/quote/onchain/check']);
    for (const quoteId of ['bolt12', 'onchain']) {
      expect((await h.coco.quotes.mint.get({ mintUrl, quoteId }))?.amountPaid).toEqual(
        Amount.from(12),
      );
      expect(await h.coco.ops.mint.listByQuote({ mintUrl, quoteId })).toEqual([]);
    }
  });

  it('restores a pending intent on a complete quote without another quote check or issuance', async () => {
    await fixed('issued', 8);
    const op = await prepare('issued');
    const response = await fetch(`${mintUrl}/v1/mint/bolt11`, {
      method: 'POST',
      body: JSON.stringify({
        quote: op.quoteId,
        outputs: op.outputData.keep.map((o) => o.blindedMessage),
      }),
    });
    expect(response.status).toBe(200);
    await h.coco.quotes.mint.refresh(ref('issued'));
    expect(await h.coco.quotes.mint.listPending()).toEqual([]);
    h.mint.requests.length = 0;
    await h.coco.reconcile();
    expect(paths()).toEqual(['/v1/restore', '/v1/checkstate']);
    expect((await h.coco.ops.mint.get(op.id))?.state).toBe('finalized');
  });

  it('keeps ambiguous issuance reserved, then replays exactly the authorized outputs', async () => {
    await fixed('interrupted', 8);
    const op = await prepare('interrupted');
    await authorize(op.id);
    h.mint.quoteCheckBehavior = 'unavailable';
    await h.coco.reconcile({ mode: 'repair' });
    expect(await h.coco.ops.mint.get(op.id)).toMatchObject({
      state: 'executing',
      outputData: op.outputData,
    });
    expect(paths()).toEqual(['/v1/mint/quote/bolt11/interrupted']);
    h.mint.quoteCheckBehavior = 'ok';
    await h.coco.reconcile({ mode: 'repair' });
    expect((await h.coco.ops.mint.get(op.id))?.state).toBe('finalized');
    expect(h.mint.requests.at(-1)).toMatchObject({
      path: '/v1/mint/bolt11',
      body: {
        quote: op.quoteId,
        outputs: op.outputData.keep.map(({ blindedMessage }) => ({
          ...blindedMessage,
          amount: Number(blindedMessage.amount),
        })),
      },
    });

    // A legacy interruption after proof persistence should finish entirely locally.
    await h.repo.mintOperationRepository.update({ ...op, state: 'executing' });
    h.mint.requests.length = 0;
    await h.coco.reconcile({ mode: 'repair' });
    expect(paths()).toEqual([]);
    expect((await h.coco.ops.mint.get(op.id))?.state).toBe('finalized');
    expect(await h.repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(1);
  });

  it('continues advancing later quotes after ambiguous issuance for one operation', async () => {
    await fixed('ambiguous', 8);
    const first = await prepare('ambiguous');
    await fixed('healthy', 8);
    const second = await prepare('healthy');
    // Both initial submission and recovery of the first request are inconclusive.
    h.mint.mintRejections.push({ code: 11004 }, { code: 11004 });
    await h.coco.reconcile();
    expect(await h.coco.ops.mint.get(first.id)).toMatchObject({
      state: 'executing',
      outputData: first.outputData,
    });
    expect((await h.coco.ops.mint.get(second.id))?.state).toBe('finalized');
  });

  it('advances multiple intents on one reusable quote without claiming its remainder', async () => {
    const remote = await h.quote({
      quote: 'offer',
      method: 'bolt12',
      amountPaid: 0,
      pubkey: ownedKey.publicKeyHex,
    });
    const quote = { mintUrl, method: 'bolt12' as const, quoteId: 'offer' };
    const first = await h.coco.ops.mint.prepare({ quote, amount: 2 });
    const second = await h.coco.ops.mint.prepare({ quote, amount: 3 });
    remote.amountPaid = 8;
    await h.coco.reconcile();
    expect(paths().filter((path) => path.endsWith('/check'))).toEqual([
      '/v1/mint/quote/bolt12/check',
    ]);
    const operations = await h.coco.ops.mint.listByQuote(quote);
    expect(operations.map((op) => op.id).sort()).toEqual([first.id, second.id].sort());
    expect(operations.map((op) => op.state)).toEqual(['finalized', 'finalized']);
    expect(remote.amountIssued).toBe(5);
  });

  it('does not spend an ambiguous reusable reservation on a second pending intent', async () => {
    await h.quote({
      quote: 'offer',
      method: 'bolt12',
      amountPaid: 8,
      pubkey: ownedKey.publicKeyHex,
    });
    const quote = { mintUrl, method: 'bolt12' as const, quoteId: 'offer' };
    const first = await h.coco.ops.mint.prepare({ quote, amount: 8 });
    await authorize(first.id);
    const second = await h.coco.ops.mint.prepare({ quote, amount: 8 });
    h.mint.restoreBehavior = 'unavailable';
    h.mint.quoteCheckBehavior = 'unavailable';
    await h.coco.reconcile({ mode: 'repair' });
    h.mint.quoteCheckBehavior = 'ok';
    h.mint.requests.length = 0;
    await h.coco.reconcile();
    expect(paths()).toEqual(['/v1/restore', '/v1/mint/quote/bolt12/check']);
    expect((await h.coco.ops.mint.get(first.id))?.state).toBe('executing');
    expect((await h.coco.ops.mint.get(second.id))?.state).toBe('pending');
  });

  it('skips active Mint Swap children and untrusted quotes', async () => {
    await fixed('child', 8);
    const child = await prepare('child');
    await authorize(child.id);
    await h.repo.mintSwap.operationRepository.create({
      ...scheduleMintSwapRetry(
        mintSwapFixtures().destination_pending,
        { category: 'transient', code: 'remote_unavailable' },
        Date.now(),
        0.5,
        Date.now() + 60_000,
      ),
      destinationMintUrl: mintUrl,
      destinationQuote: ref('child'),
      destinationOperationId: child.id,
    });
    await h.coco.reconcile({ mode: 'repair' });
    await h.coco.reconcile();
    expect(paths()).toEqual([]);
    expect((await h.coco.ops.mint.get(child.id))?.state).toBe('executing');
    await fixed('untrusted', 8);
    const pending = await prepare('untrusted');
    await h.coco.mint.untrustMint(mintUrl);
    await h.coco.reconcile();
    expect(paths()).toEqual([]);
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('pending');
  });

  it('checks only owned quotes in the family sweep and rejects overlapping sweeps', async () => {
    await fixed('owned', 8);
    const op = await prepare('owned');
    await fixed('other', 8);
    const recovery = h.coco.ops.mint.recovery;
    const running = recovery.run();
    expect(recovery.inProgress()).toBe(true);
    await expect(recovery.run()).rejects.toThrow('Recovery is already in progress');
    await running;
    expect(recovery.inProgress()).toBe(false);
    expect((await h.coco.ops.mint.get(op.id))?.state).toBe('finalized');
    expect(paths()).toEqual(['/v1/mint/quote/bolt11/owned', '/v1/mint/bolt11']);
  });

  it('propagates enumeration failures before starting checks', async () => {
    await fixed('waiting');
    h.repo.mintQuoteRepository.getPendingMintQuotes = async () => {
      throw new Error('quotes unavailable');
    };
    await expect(h.coco.reconcile()).rejects.toThrow('quotes unavailable');
    h.repo.mintOperationRepository.getByState = async () => {
      throw new Error('operations unavailable');
    };
    await expect(h.coco.reconcile()).rejects.toThrow('operations unavailable');
    expect(paths()).toEqual([]);
  });

  it('falls back after an incompatible endpoint and stops on a rate-limited single', async () => {
    for (const id of ['a', 'b', 'c', 'd']) await fixed(id);
    const attempts: string[] = [];
    globalThis.fetch = (async (input) => {
      const path = new URL(String(input)).pathname;
      attempts.push(path);
      return Response.json({ error: 'unavailable' }, { status: path === check ? 404 : 429 });
    }) as typeof fetch;
    await h.coco.reconcile();
    expect(attempts).toEqual([check, '/v1/mint/quote/bolt11/a']);
  });

  it('downgrades a rejected batch to singles for the entire outstanding group', async () => {
    for (const id of ['a', 'b', 'c', 'd', 'e']) (await fixed(id)).amountPaid = 8;
    // The advertised limit was three when the mint was added.
    h.mint.nut29 = { max_batch_size: 1, methods: ['bolt11'] };
    await h.coco.reconcile();
    expect(paths()).toEqual([
      check,
      ...['a', 'b', 'c', 'd', 'e'].map((id) => '/v1/mint/quote/bolt11/' + id),
    ]);
    expect((await h.coco.quotes.mint.listPending()).every((q) => q.amountPaid.equals(8))).toBe(
      true,
    );
  });

  it('retries only conflicting batch members and keeps explicit refresh target-isolated', async () => {
    for (const id of ['a', 'b', 'c']) (await fixed(id)).amountPaid = 8;
    await h.coco.quotes.mint.refresh(ref('a'));
    expect(paths()).toEqual(['/v1/mint/quote/bolt11/a']);
    const serve = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = (async (input, init) => {
      if (new URL(String(input)).pathname !== check) return serve(input, init);
      attempts++;
      return Response.json([
        h.mint.quoteResponse('a'),
        { ...h.mint.quoteResponse('b'), request: 'different' },
        h.mint.quoteResponse('c'),
      ]);
    }) as typeof fetch;
    await h.coco.reconcile();
    expect(attempts).toBe(1);
    expect(paths()).toEqual(['/v1/mint/quote/bolt11/a', '/v1/mint/quote/bolt11/b']);
    expect((await h.coco.quotes.mint.get(ref('c')))?.amountPaid).toEqual(Amount.from(8));
  });

  for (const failure of [429, 503, 401, 'network'] as const)
    it(`stops only the affected mint on ${failure}`, async () => {
      const other = 'https://healthy.test';
      for (const id of ['a', 'b', 'c', 'd']) await fixed(id);
      await h.quote({
        quote: 'offer',
        method: 'bolt12',
        amountPaid: 0,
        pubkey: ownedKey.publicKeyHex,
      });
      await h.coco.mint.addMint(other, { trusted: true });
      const healthy = await h.coco.quotes.mint.create({
        mintUrl: other,
        method: 'bolt11',
        amount: 8,
      });
      const op = await h.coco.ops.mint.prepare({ quote: healthy, amount: 8 });
      h.mint.quotes.get(healthy.quoteId)!.amountPaid = 8;
      const serve = globalThis.fetch;
      const attempts: string[] = [];
      globalThis.fetch = (async (input, init) => {
        const url = new URL(String(input));
        if (url.origin !== mintUrl) return serve(input, init);
        attempts.push(url.pathname);
        if (failure === 'network') throw new TypeError('offline');
        return Response.json({ error: 'unavailable' }, { status: failure });
      }) as typeof fetch;
      await h.coco.reconcile();
      expect(attempts).toEqual([check]);
      expect((await h.coco.ops.mint.get(op.id))?.state).toBe('finalized');
    });
});
