import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Amount } from '@cashu/cashu-ts';
import type { CocoConfig } from '../../Manager.ts';
import type { Plugin } from '../../plugin.ts';
import type { BatchMintBehavior } from '../fixtures/BatchMintMint.ts';
import { mintSwapFixtures } from '../fixtures/MintSwap.ts';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';

const PROCESS_INTERVAL_MS = 50;

/** Hold the processor's clock boundary until all observations in a turn have committed. */
async function inOneProcessingTurn(work: () => Promise<void>): Promise<void> {
  const setTimer = globalThis.setTimeout;
  const clearTimer = globalThis.clearTimeout;
  const held = new Map<ReturnType<typeof setTimeout>, () => void>();
  const setSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay = 0,
    ...args: unknown[]
  ) => {
    if (delay !== PROCESS_INTERVAL_MS) return setTimer(callback, delay, ...args);
    const timer = setTimer(() => {}, 2 ** 31 - 1);
    held.set(timer, () => callback(...args));
    return timer;
  }) as typeof setTimeout);
  const clearSpy = spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
    held.delete(timer as ReturnType<typeof setTimeout>);
    clearTimer(timer as ReturnType<typeof setTimeout>);
  });
  let completed = false;
  try {
    await work();
    completed = true;
  } finally {
    setSpy.mockRestore();
    clearSpy.mockRestore();
    for (const [timer, callback] of held) {
      clearTimer(timer);
      if (completed) callback();
    }
  }
}

/**
 * Automatic claiming through Batch Mint Operations: the real Mint Operation Processor and startup
 * sweep over Memory repositories and an in-process HTTP mint with real blind signatures.
 */
describe('Automatic Batch Mint claiming', () => {
  let h: BatchMintHarness;

  beforeEach(async () => {
    h = await createBatchMintHarness();
  });

  async function openSession(
    processor: NonNullable<CocoConfig['processors']>['mintOperationProcessor'],
    plugins?: readonly Plugin[],
    watchers?: CocoConfig['watchers'],
  ) {
    await h.dispose();
    h = await createBatchMintHarness({
      repo: h.repo,
      mint: h.mint,
      plugins,
      watchers,
      processors: { mintOperationProcessor: processor },
    });
  }

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });

  const unpaid = async (quote: string, amount = 10) =>
    h.quote({ quote, method: 'bolt11', amount, amountPaid: 0 });

  /** Pay quotes at the HTTP boundary and commit observations through the public API. */
  const payAndRefresh = async (...quoteIds: string[]) => {
    for (const quoteId of quoteIds) {
      const quote = h.mint.quotes.get(quoteId)!;
      quote.amountPaid = quote.amount!;
    }
    for (const quoteId of quoteIds)
      await h.coco.quotes.mint.refresh({ mintUrl: h.mint.mintUrl, quoteId });
  };

  const paid = async (quote: string, amount = 10) =>
    h.quote({ quote, method: 'bolt11', amount, amountPaid: amount });

  /** Mint requests by kind, in the order the mint received them. */
  const mintCalls = () =>
    h.mint.requests
      .filter(({ path }) => /^\/v1\/mint\/\w+(\/batch)?$/.test(path))
      .map(({ path, body }) =>
        path.endsWith('/batch')
          ? { batch: (body as { quotes: string[] }).quotes }
          : { single: (body as { quote: string }).quote },
      );

  const quoteChecks = () =>
    h.mint.requests
      .filter(({ path }) => path.startsWith('/v1/mint/quote/'))
      .map(({ path, body }) => [path, (body as { quotes: string[] } | undefined)?.quotes]);

  describe('startup sweep', () => {
    it('checks compatible chunks independently and defers a malformed chunk without fan-out', async () => {
      for (const [method, unit, ids] of [
        ['bolt12', 'sat', ['a', 'b', 'c', 'd', 'e']],
        ['bolt12', 'usd', ['f', 'g']],
        ['onchain', 'sat', ['h', 'i']],
      ] as const) {
        for (const quote of ids)
          await h.quote({ quote, method, unit, amountPaid: 8, pubkey: ownedKey.publicKeyHex });
      }
      await h.quote({
        quote: 'empty',
        method: 'bolt12',
        amountPaid: 0,
        pubkey: ownedKey.publicKeyHex,
      });
      h.mint.checkQuoteBatchResponse = (quotes) => {
        if (quotes[0]?.quote === 'a')
          return Response.json([
            { ...quotes[0], amount_paid: 9 },
            quotes[1],
            { ...quotes[2], amount_issued: 10 },
          ]);
      };
      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      expect(quoteChecks()).toEqual([
        ['/v1/mint/quote/bolt12/check', ['a', 'b', 'c']],
        ['/v1/mint/quote/bolt12/check', ['d', 'e']],
        ['/v1/mint/quote/bolt12/check', ['f', 'g']],
        ['/v1/mint/quote/onchain/check', ['h', 'i']],
      ]);
      expect(mintCalls()).toEqual([
        { batch: ['d', 'e'] },
        { batch: ['f', 'g'] },
        { batch: ['h', 'i'] },
      ]);
    });

    it('caps automatic checks at 100 and rejects an oversized explicit group without splitting it', async () => {
      await h.dispose();
      h.uninstall();
      h = await createBatchMintHarness({ nut29: { max_batch_size: 250 } });
      const method = 'bolt12';
      const ids = Array.from({ length: 102 }, (_, i) => `q-${i}`);
      for (const quote of ids)
        await h.quote({ quote, method, amountPaid: 1, pubkey: ownedKey.publicKeyHex });
      const mintUrl = h.mint.mintUrl;
      await expect(
        h.coco.ops.mint.batch.execute({
          mintUrl,
          method,
          members: ids.map((quoteId) => ({ quoteId })),
        }),
      ).rejects.toMatchObject({ reason: 'batch_too_large' });
      expect(quoteChecks()).toEqual([]);
      h.mint.checkQuoteBatchResponse = (quotes) => {
        if (quotes.length === 100) return Response.json(quotes.slice(1));
      };
      await openSession({ processIntervalMs: 200 });
      await h.coco.waitForMintOperationProcessor();
      expect(quoteChecks()).toEqual([
        ['/v1/mint/quote/bolt12/check', ids.slice(0, 100)],
        ['/v1/mint/quote/bolt12/check', ids.slice(100)],
      ]);
      expect(mintCalls()).toEqual([{ batch: ids.slice(100) }]);
    });

    it('claims each chunk within the batch limit as one Batch Mint Operation', async () => {
      for (const quote of ['a', 'b', 'c', 'd']) await paid(quote);

      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      expect(mintCalls()).toEqual([{ batch: ['a', 'b', 'c'] }, { single: 'd' }]);
      const [batch] = await h.coco.ops.mint.batch.listByQuote({
        mintUrl: h.mint.mintUrl,
        quoteId: 'a',
      });
      expect(batch?.state).toBe('finalized');
      expect(
        (await h.coco.ops.mint.listByQuote({ mintUrl: h.mint.mintUrl, quoteId: 'd' })).map(
          (operation) => operation.state,
        ),
      ).toEqual(['finalized']);
    });

    it('keeps standalone claims for quotes batching cannot cover', async () => {
      await h.dispose();
      h.uninstall();
      h = await createBatchMintHarness({ nut29: { max_batch_size: 3, methods: ['bolt11'] } });
      await paid('a');
      await paid('b');
      await h.quote({ quote: 'usd', method: 'bolt11', unit: 'usd', amount: 10, amountPaid: 10 });
      await paid('pending');
      await h.coco.ops.mint.prepare({
        quote: { mintUrl: h.mint.mintUrl, method: 'bolt11', quoteId: 'pending' },
        amount: 10,
      });
      await paid('swapped');
      await h.repo.mintSwap.operationRepository.create({
        ...mintSwapFixtures('swap').preparing,
        destinationMintUrl: h.mint.mintUrl,
        destinationQuote: { mintUrl: h.mint.mintUrl, method: 'bolt11', quoteId: 'swapped' },
      });
      for (const quote of ['x', 'y'])
        await h.quote({ quote, method: 'bolt12', amountPaid: 10, pubkey: ownedKey.publicKeyHex });

      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      const calls = mintCalls();
      expect(calls.filter((call) => 'batch' in call)).toEqual([{ batch: ['a', 'b'] }]);
      expect(
        calls
          .filter((call) => 'single' in call)
          .map((call) => (call as { single: string }).single)
          .sort(),
      ).toEqual(['pending', 'usd', 'x', 'y']);
      expect(h.mint.quotes.get('swapped')!.amountIssued).toBe(0);
    });

    it('claims reusable quotes at their full available amount', async () => {
      for (const quote of ['x', 'y'])
        await h.quote({
          quote,
          method: 'onchain',
          amountPaid: 50,
          amountIssued: 20,
          pubkey: ownedKey.publicKeyHex,
        });

      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      expect(
        h.mint.batchRequests.map(({ quotes, quote_amounts }) => [quotes, quote_amounts]),
      ).toEqual([
        [
          ['x', 'y'],
          [30, 30],
        ],
      ]);
      const [batch] = await h.coco.ops.mint.batch.listByQuote({
        mintUrl: h.mint.mintUrl,
        quoteId: 'x',
      });
      expect(batch?.state).toBe('finalized');
      expect(batch?.members.map((member) => member.amount)).toEqual([
        Amount.from(30),
        Amount.from(30),
      ]);
    });
  });

  describe('Mint Operation Processor', () => {
    it.each([29_999, 30_000])(
      'groups observations before checking an automatic claim at %i ms',
      async (elapsed) => {
        using clock = spyOn(performance, 'now').mockReturnValue(0);
        const mintUrl = h.mint.mintUrl;
        for (const quote of ['a', 'b'])
          await h.quote({ quote, method: 'onchain', amountPaid: 0, pubkey: ownedKey.publicKeyHex });
        await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
        await h.coco.waitForMintOperationProcessor();
        await inOneProcessingTurn(async () => {
          for (const quoteId of ['a', 'b']) {
            h.mint.quotes.get(quoteId)!.amountPaid = 8;
            await h.coco.quotes.mint.refresh({ mintUrl, quoteId });
            clock.mockReturnValue(1);
          }
          clock.mockReturnValue(elapsed);
        });
        await h.coco.waitForMintOperationProcessor();
        expect(quoteChecks()).toEqual([
          ['/v1/mint/quote/onchain/a', undefined],
          ['/v1/mint/quote/onchain/b', undefined],
          ...(elapsed === 30_000 ? [['/v1/mint/quote/onchain/check', ['a', 'b']]] : []),
        ]);
        expect(mintCalls()).toEqual([{ batch: ['a', 'b'] }]);
      },
    );

    it.each(['bolt12', 'onchain'] as const)(
      'rechecks %s after settlement when the payment event was already consumed',
      async (method) => {
        await openSession({ processIntervalMs: 5 });
        await h.coco.waitForMintOperationProcessor();
        for (const quote of ['a', 'b'])
          await h.quote({ quote, method, amountPaid: 10, pubkey: ownedKey.publicKeyHex });
        const mintUrl = h.mint.mintUrl;
        h.mint.onBatchIssued = async () => {
          h.mint.onBatchIssued = undefined;
          h.mint.quotes.get('b')!.amountPaid += 4;
          await h.coco.quotes.mint.refresh({ mintUrl, quoteId: 'b' });
          await h.coco.waitForMintOperationProcessor();
          expect(mintCalls()).toEqual([{ batch: ['a', 'b'] }]);
        };
        await h.coco.ops.mint.batch.execute({
          mintUrl,
          method,
          members: [{ quoteId: 'a' }, { quoteId: 'b' }],
        });
        await h.coco.waitForMintOperationProcessor();
        expect(mintCalls()).toEqual([{ batch: ['a', 'b'] }, { single: 'b' }]);
        expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(24);
      },
    );

    it.each(['bolt12', 'onchain'] as const)(
      'collects deposits made during an automatic %s batch for one follow-up batch',
      async (method) => {
        for (const quote of ['a', 'b'])
          await h.quote({ quote, method, amountPaid: 10, pubkey: ownedKey.publicKeyHex });
        h.mint.onBatchIssued = async () => {
          h.mint.onBatchIssued = undefined;
          for (const quoteId of ['a', 'b']) {
            h.mint.quotes.get(quoteId)!.amountPaid += 4;
            await h.coco.quotes.mint.refresh({ mintUrl: h.mint.mintUrl, quoteId });
          }
        };
        await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
        await h.coco.waitForMintOperationProcessor();
        expect(h.mint.batchRequests.map((request) => request.quote_amounts)).toEqual([
          [10, 10],
          [4, 4],
        ]);
        expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(28);
        expect(mintCalls()).toHaveLength(2);
      },
    );

    it('collects claims from quote updates over one processing turn and groups them', async () => {
      for (const quote of ['a', 'b', 'c', 'd']) await unpaid(quote);
      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();
      expect(mintCalls()).toEqual([]);

      // A quote paid while the turn's batch is in flight belongs to the next turn.
      h.mint.onBatchIssued = async () => {
        h.mint.onBatchIssued = undefined;
        await inOneProcessingTurn(() => payAndRefresh('d'));
      };
      await inOneProcessingTurn(() => payAndRefresh('a', 'b', 'c'));
      await h.coco.waitForMintOperationProcessor();

      expect(mintCalls()).toEqual([{ batch: ['a', 'b', 'c'] }, { single: 'd' }]);
    });

    it('claims a quote whose Mint Operation was just prepared without waiting for the turn', async () => {
      await openSession({ processIntervalMs: 60_000 });
      await h.coco.waitForMintOperationProcessor();
      await paid('p');

      await h.coco.ops.mint.prepare({
        quote: { mintUrl: h.mint.mintUrl, method: 'bolt11', quoteId: 'p' },
        amount: 10,
      });
      await h.coco.waitForMintOperationProcessor();

      expect(mintCalls()).toEqual([{ single: 'p' }]);
    });

    it('claims still-claimable members of a rejected batch as new standalone Mint Operations', async () => {
      for (const quote of ['a', 'b', 'c']) await paid(quote);
      h.mint.batchBehaviors.push({ code: 20007, detail: 'quote expired' });
      // Another device claims `c` while the batch is being rejected.
      const onFailed = async () => {
        h.mint.quotes.get('c')!.amountIssued = 10;
        await h.persist('c');
      };

      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS }, [
        {
          name: 'batch-race',
          onReady: (ctx) => {
            ctx.on('batch-mint-op:failed', onFailed);
          },
        },
      ]);
      await h.coco.waitForMintOperationProcessor();

      expect(mintCalls()).toEqual([{ batch: ['a', 'b', 'c'] }, { single: 'a' }, { single: 'b' }]);
      const [failed] = await h.coco.ops.mint.batch.listByQuote({
        mintUrl: h.mint.mintUrl,
        quoteId: 'a',
      });
      expect(failed?.state).toBe('failed');
      const batchOutputs = new Set(h.mint.batchRequests[0]!.outputs.map((output) => output.B_));
      const singleOutputs = h.mint.requests
        .filter(({ path }) => path === '/v1/mint/bolt11')
        .flatMap(({ body }) => (body as { outputs: Array<{ B_: string }> }).outputs);
      expect(singleOutputs.length).toBeGreaterThan(0);
      expect(singleOutputs.some((output) => batchOutputs.has(output.B_))).toBe(false);
      for (const quoteId of ['a', 'b'])
        expect(
          (await h.coco.ops.mint.listByQuote({ mintUrl: h.mint.mintUrl, quoteId })).map(
            (operation) => operation.state,
          ),
        ).toEqual(['finalized']);
      expect(await h.coco.ops.mint.listByQuote({ mintUrl: h.mint.mintUrl, quoteId: 'c' })).toEqual(
        [],
      );
    });

    it('claims the members of a batch admission rejected as standalone Mint Operations', async () => {
      for (const quote of ['a', 'b', 'c', 'd', 'e', 'f']) await paid(quote);
      // `e` gains a standalone Mint Operation after the second chunk was grouped.
      h.mint.onBatchIssued = async () => {
        h.mint.onBatchIssued = undefined;
        await h.coco.ops.mint.prepare({
          quote: { mintUrl: h.mint.mintUrl, method: 'bolt11', quoteId: 'e' },
          amount: 10,
        });
      };

      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      expect(h.mint.batchRequests.map(({ quotes }) => quotes)).toEqual([['a', 'b', 'c']]);
      for (const quoteId of ['d', 'e', 'f'])
        expect(
          (await h.coco.ops.mint.listByQuote({ mintUrl: h.mint.mintUrl, quoteId })).map(
            (operation) => operation.state,
          ),
        ).toEqual(['finalized']);
    });
  });

  describe('batching unavailable marker', () => {
    /** Startup batch of `a` and `b` answered with `behavior`, then a later turn pays `d` and `e`. */
    const runTwoTurns = async (behavior: BatchMintBehavior, watchers?: CocoConfig['watchers']) => {
      await paid('a');
      await paid('b');
      await unpaid('d');
      await unpaid('e');
      h.mint.batchBehaviors.push(behavior);
      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS }, undefined, watchers);
      await h.coco.waitForMintOperationProcessor();
      await inOneProcessingTurn(() => payAndRefresh('d', 'e'));
      await h.coco.waitForMintOperationProcessor();
    };

    it('claims standalone for the rest of the session after 11017 and reclaims the failed batch', async () => {
      await runTwoTurns({ code: 11017, detail: 'batch too large' });

      expect(mintCalls()).toEqual([
        { batch: ['a', 'b'] },
        { single: 'a' },
        { single: 'b' },
        { single: 'd' },
        { single: 'e' },
      ]);
    });

    it('keeps watcher quote checks batched after mint batching becomes unavailable', async () => {
      const quoteIds = ['watch-a', 'watch-b', 'watch-c'];
      for (const quoteId of quoteIds) await unpaid(quoteId);
      await runTwoTurns({ code: 11017 }, { mintOperationWatcher: {} });
      const requestsBeforePayment = h.mint.requests.length;
      const observed = new Set<string>();
      const paidObservations = new Promise<void>((resolve) => {
        h.coco.on('mint-quote:updated', ({ quoteId, quote }) => {
          if (quoteIds.includes(quoteId) && quote.state === 'PAID') observed.add(quoteId);
          if (observed.size === quoteIds.length) resolve();
        });
      });
      for (const quoteId of quoteIds) h.mint.quotes.get(quoteId)!.amountPaid = 10;
      await paidObservations;
      await h.coco.dispose();

      // The same Session retains its unavailable mint-batching marker while quote checks batch.
      const checks = h.mint.requests
        .slice(requestsBeforePayment)
        .filter(({ path }) => path === '/v1/mint/quote/bolt11/check')
        .map(({ body }) => (body as { quotes: string[] }).quotes);
      expect(
        checks.some((quotes) => quotes.length >= 2 && quotes.some((id) => quoteIds.includes(id))),
      ).toBe(true);
    });

    for (const behavior of ['unsupported', 'unparseable', 'wrong-shape'] as const) {
      it(`claims standalone after a ${behavior} response while the ambiguous batch keeps its quotes`, async () => {
        await runTwoTurns(behavior);

        expect(mintCalls()).toEqual([{ batch: ['a', 'b'] }, { single: 'd' }, { single: 'e' }]);
        const [batch] = await h.coco.ops.mint.batch.listByQuote({
          mintUrl: h.mint.mintUrl,
          quoteId: 'a',
        });
        expect(batch?.state).toBe('executing');
      });
    }

    it('claims later chunks standalone once an earlier chunk sets the marker', async () => {
      for (const quote of ['a', 'b', 'c', 'd', 'e']) await paid(quote);
      h.mint.batchBehaviors.push('unsupported');

      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      expect(mintCalls()).toEqual([{ batch: ['a', 'b', 'c'] }, { single: 'd' }, { single: 'e' }]);
    });

    it('starts a new Coco Session without the marker', async () => {
      await runTwoTurns('unsupported');
      await h.dispose();
      for (const quote of ['f', 'g']) await paid(quote);

      h = await createBatchMintHarness({ repo: h.repo, mint: h.mint });
      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      expect(h.mint.batchRequests.map(({ quotes }) => quotes).slice(-1)).toEqual([['f', 'g']]);
    });

    for (const behavior of ['network', 'server', 'unauthorized', 'rate-limited'] as const) {
      it(`keeps batching after a ${behavior} failure`, async () => {
        await runTwoTurns(behavior);

        expect(mintCalls()).toEqual([{ batch: ['a', 'b'] }, { batch: ['d', 'e'] }]);
      });
    }
  });

  describe('configuration and lifecycle', () => {
    it('keeps processor options fixed when the caller mutates its configuration', async () => {
      const options = { autoClaimMintQuotes: false, processIntervalMs: PROCESS_INTERVAL_MS };
      await openSession(options);
      options.autoClaimMintQuotes = true;
      for (const quote of ['fixed-a', 'fixed-b']) await paid(quote);
      await h.coco.ensureSubscriptions();
      await h.coco.quotes.mint.refresh({ mintUrl: h.mint.mintUrl, quoteId: 'fixed-a' });
      await h.coco.waitForMintOperationProcessor();
      expect(mintCalls()).toEqual([]);
      expect(
        await h.coco.ops.mint.listByQuote({ mintUrl: h.mint.mintUrl, quoteId: 'fixed-a' }),
      ).toEqual([]);
    });

    it('claims one standalone Mint Operation per quote with batchMintQuotes: false', async () => {
      for (const quote of ['a', 'b']) await paid(quote);
      for (const quote of ['c', 'd', 'e', 'f']) await unpaid(quote);
      await openSession({
        processIntervalMs: PROCESS_INTERVAL_MS,
        batchMintQuotes: false,
      });
      await h.coco.waitForMintOperationProcessor();
      await inOneProcessingTurn(() => payAndRefresh('c', 'd'));
      await h.coco.waitForMintOperationProcessor();

      expect(mintCalls()).toEqual([
        { single: 'a' },
        { single: 'b' },
        { single: 'c' },
        { single: 'd' },
      ]);
      h.mint.quotes.get('e')!.amountPaid = 10;
      h.mint.quotes.get('f')!.amountPaid = 10;
      await h.persist('e');
      await h.persist('f');
      const explicit = await h.coco.ops.mint.batch.execute({
        mintUrl: h.mint.mintUrl,
        method: 'bolt11',
        members: [{ quoteId: 'e' }, { quoteId: 'f' }],
      });
      expect(explicit.state).toBe('finalized');
    });

    it('discards collected claims on disposal, and a new Session claims them together', async () => {
      for (const quote of ['a', 'b', 'c']) await unpaid(quote);
      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      // Resolves once the stop started mid-batch has drained the processor's owned work.
      const stopped = new Promise<void>((resolve) => {
        h.mint.onBatchIssued = async () => {
          h.mint.onBatchIssued = undefined;
          // `c` is collected for the next turn, then the processor stops mid-batch.
          await inOneProcessingTurn(async () => {
            await payAndRefresh('c');
            resolve(h.coco.dispose());
          });
        };
      });
      await inOneProcessingTurn(() => payAndRefresh('a', 'b'));
      await stopped;

      // The submitted batch completed; the collected claim for `c` was not started.
      expect(mintCalls()).toEqual([{ batch: ['a', 'b'] }]);

      // The next start's sweep finds `c` still unclaimed and claims it with `d`.
      await paid('d');
      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();
      expect(mintCalls()).toEqual([{ batch: ['a', 'b'] }, { batch: ['c', 'd'] }]);
    });

    it('resolves a wait for a collected claim when disposal discards it', async () => {
      await openSession({ processIntervalMs: 60_000 });
      await h.coco.waitForMintOperationProcessor();

      await unpaid('a');
      await payAndRefresh('a');
      let waited = false;
      const wait = h.coco.waitForMintOperationProcessor().then(() => {
        waited = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      // The claim is collected for a batch window that has not ended.
      expect(waited).toBe(false);

      await h.coco.dispose();
      await wait;

      expect(mintCalls()).toEqual([]);
    });

    it('discards collected claims for a mint that is untrusted, even if trusted again', async () => {
      for (const quote of ['a', 'b']) await unpaid(quote);
      await openSession({ processIntervalMs: PROCESS_INTERVAL_MS });
      await h.coco.waitForMintOperationProcessor();

      await unpaid('c');
      await inOneProcessingTurn(async () => {
        await payAndRefresh('a', 'b');
        await h.coco.mint.untrustMint(h.mint.mintUrl);
        await h.coco.mint.trustMint(h.mint.mintUrl);
        // `c` joins the same turn after the untrusted mint's earlier claims were discarded.
        await payAndRefresh('c');
      });
      await h.coco.waitForMintOperationProcessor();

      expect(mintCalls()).toEqual([{ single: 'c' }]);
    });
  });
});
