import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import { ControlledSocket } from '../fixtures/ControlledSocket.ts';

describe.each(['bolt12', 'onchain'] as const)('%s Mint Quote verification', (method) => {
  let h: BatchMintHarness;
  let elapsed: number;
  let restoreClock: () => void;
  beforeEach(async () => {
    elapsed = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => elapsed);
    restoreClock = () => clock.mockRestore();
    h = await createBatchMintHarness();
  });
  afterEach(async () => {
    restoreClock();
    await h.dispose();
    h.uninstall();
  });

  const ref = (quoteId = 'a') => ({ mintUrl: h.mint.mintUrl, method, quoteId });
  const fund = (quote = 'a', amountPaid = 10) =>
    h.quote({ quote, method, amountPaid, pubkey: ownedKey.publicKeyHex });
  const prepare = (amount: number, quoteId = 'a') =>
    h.coco.ops.mint.prepare({ quote: ref(quoteId), amount });
  const polls = (quoteId = 'a') =>
    h.mint.requests.filter(({ path }) => path === `/v1/mint/quote/${method}/${quoteId}`);
  const counter = async () =>
    (await h.repo.counterRepository.getCounter(h.mint.mintUrl, h.mint.keysetId()))?.counter;
  const batch = () =>
    h.coco.ops.mint.batch.execute({
      mintUrl: h.mint.mintUrl,
      method,
      members: [{ quoteId: 'a' }, { quoteId: 'b' }],
    });

  it('keeps matching quote IDs and accounting at different mints independent', async () => {
    await fund();
    const stored = await h.coco.quotes.mint.refresh(ref());
    const other = { ...ref(), mintUrl: 'https://other-mint.test' };
    await h.coco.mint.addMint(other.mintUrl, { trusted: true });
    await h.repo.mintQuoteRepository.upsertMintQuote({ ...stored, mintUrl: other.mintUrl });
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(h.coco.ops.mint.prepare({ quote: other, amount: 10 })).rejects.toMatchObject({
      status: 503,
    });
    expect((await prepare(10)).state).toBe('pending');
  });

  it.each([4, 10])(
    'recalculates the automatic draw after another wallet claims %i sats during a slow unlock',
    async (issued) => {
      const remote = await fund();
      const before = await counter();
      await h.dispose();
      h = await createBatchMintHarness({
        mint: h.mint,
        repo: h.repo,
        processors: { mintOperationProcessor: { processIntervalMs: 5, batchMintQuotes: false } },
        seedGetter: async () => {
          if (polls().length === 1) {
            elapsed = 30_000;
            remote.amountIssued = issued;
          }
          return new Uint8Array(64).fill(5);
        },
      });
      await h.coco.waitForMintOperationProcessor();
      const operations = await h.coco.ops.mint.listByQuote(ref());
      expect(operations.map((op) => [op.amount.toNumber(), op.state])).toEqual(
        issued === 10 ? [] : [[6, 'finalized']],
      );
      if (issued === 10) expect(await counter()).toBe(before);
      expect(remote.amountIssued).toBe(10);
    },
  );

  it('rechecks an expired member before choosing batch amounts when another poll takes 30 seconds', async () => {
    const first = await fund();
    await fund('b');
    h.mint.checkQuoteResponse = (quote) => {
      if (quote.quote === 'b') {
        first.amountIssued = 4;
        elapsed = 30_000;
      }
      return Response.json(quote);
    };
    expect((await batch()).state).toBe('finalized');
    expect(h.mint.batchRequests[0]?.quote_amounts).toEqual([6, 10]);
    expect(polls()).toHaveLength(2);
    expect(polls('b')).toHaveLength(1);
  });

  it('does not reserve or allocate any member when the mint cannot verify one of them', async () => {
    await fund();
    const b = await fund('b');
    const before = await counter();
    h.mint.checkQuoteResponse = (quote) =>
      quote.quote === 'b'
        ? Response.json({ error: 'unavailable' }, { status: 503 })
        : Response.json(quote);
    await expect(batch()).rejects.toMatchObject({ status: 503 });
    expect(await h.coco.ops.mint.batch.listByQuote(ref())).toEqual([]);
    expect(h.mint.batchRequests).toEqual([]);
    expect(await counter()).toBe(before);
    h.mint.checkQuoteResponse = undefined;
    b.amountIssued = 4;
    expect((await batch()).state).toBe('finalized');
    expect(h.mint.batchRequests[0]?.quote_amounts).toEqual([10, 6]);
    expect(polls()).toHaveLength(1);
    expect(polls('b')).toHaveLength(2);
  });

  it('stops without allocating if slow polls keep expiring other batch members', async () => {
    await fund();
    await fund('b');
    const before = await counter();
    h.mint.onQuoteChecked = () => {
      elapsed += 30_000;
    };
    await expect(batch()).rejects.toThrow('expired during preparation');
    expect(polls()).toHaveLength(2);
    expect(polls('b')).toHaveLength(1);
    expect(h.mint.batchRequests).toEqual([]);
    expect(await counter()).toBe(before);
  });

  it('only groups verified quotes for automatic claims and leaves the unavailable member free', async () => {
    const first = await fund();
    first.amountIssued = 4;
    await fund('b');
    await fund('c');
    h.mint.checkQuoteResponse = (quote) =>
      quote.quote === 'b'
        ? Response.json({ error: 'unavailable' }, { status: 503 })
        : Response.json(quote);
    await h.dispose();
    h = await createBatchMintHarness({
      mint: h.mint,
      repo: h.repo,
      processors: { mintOperationProcessor: { processIntervalMs: 5 } },
    });
    await h.coco.waitForMintOperationProcessor();
    expect(h.mint.batchRequests).toMatchObject([{ quotes: ['a', 'c'], quote_amounts: [6, 10] }]);
    expect(polls('b')).toHaveLength(1);
    expect(await h.coco.ops.mint.listByQuote(ref('b'))).toEqual([]);
    expect(await h.coco.ops.mint.batch.listByQuote(ref('b'))).toEqual([]);
  });

  it('checks again after a definitive rejection releases the quote', async () => {
    await fund();
    h.mint.mintRejections.push({ code: 12002 });
    expect((await h.coco.ops.mint.execute(await prepare(4))).state).toBe('failed');
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(4)).rejects.toMatchObject({ status: 503 });
  });

  it('defers a member whose check expires and fails after automatic grouping', async () => {
    await fund();
    await fund('b');
    h.mint.checkQuoteResponse = (quote) => {
      if (quote.quote === 'b') elapsed = 30_000;
      if (quote.quote === 'a' && elapsed === 30_000)
        return Response.json({ error: 'unavailable' }, { status: 503 });
      return Response.json(quote);
    };
    await h.dispose();
    h = await createBatchMintHarness({
      mint: h.mint,
      repo: h.repo,
      processors: { mintOperationProcessor: { processIntervalMs: 5 } },
    });
    await h.coco.waitForMintOperationProcessor();
    expect(await h.coco.ops.mint.listByQuote(ref())).toEqual([]);
    expect(h.mint.batchRequests).toEqual([]);
    expect((await h.coco.ops.mint.listByQuote(ref('b'))).map(({ state }) => state)).toEqual([
      'finalized',
    ]);
    expect(polls()).toHaveLength(2);
  });

  it('retires a verification obtained while a standalone draw was awaiting Restore', async () => {
    await fund();
    const pending = await prepare(4);
    h.mint.droppedMintResponses = 1;
    h.mint.restoreBehavior = 'unavailable';
    await expect(h.coco.ops.mint.execute(pending.id)).rejects.toThrow();
    await h.coco.quotes.mint.refresh(ref());
    h.mint.restoreBehavior = 'all';
    h.mint.quoteCheckBehavior = 'unavailable';
    await h.coco.ops.mint.recovery.run();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('finalized');
    await expect(prepare(6)).rejects.toMatchObject({ status: 503 });
  });

  it.each(['initial', 'replay', 'restore'])(
    'invalidates just the settled batch members after %s issuance',
    async (path) => {
      for (const id of ['a', 'b', 'c']) await fund(id);
      await h.coco.quotes.mint.refresh(ref('c'));
      if (path === 'replay') h.mint.batchBehaviors.push('network');
      if (path === 'restore') h.mint.batchBehaviors.push('issue-then-drop', { code: 11003 });
      const operation = await h.coco.ops.mint.batch.execute({
        mintUrl: h.mint.mintUrl,
        method,
        members: [
          { quoteId: 'a', amount: 4 },
          { quoteId: 'b', amount: 5 },
        ],
      });
      h.mint.quoteCheckBehavior = 'unavailable';
      if (path !== 'initial') {
        expect(operation.state).toBe('executing');
        await h.coco.ops.mint.batch.recovery.run();
      }
      expect((await h.coco.ops.mint.batch.get(operation.id))?.state).toBe('finalized');
      const before = await counter();
      await expect(prepare(6)).rejects.toMatchObject({ status: 503 });
      await expect(prepare(5, 'b')).rejects.toMatchObject({ status: 503 });
      expect(await counter()).toBe(before);
      expect((await prepare(10, 'c')).state).toBe('pending');
      expect(polls('c')).toHaveLength(1);
    },
  );

  async function watch() {
    await h.dispose();
    const socket = new ControlledSocket();
    const started = Promise.withResolvers<Record<string, unknown>[]>();
    const response = Promise.withResolvers<Response>();
    h.mint.checkBatchResponse = (quotes) => {
      started.resolve(quotes);
      return response.promise;
    };
    h = await createBatchMintHarness({
      mint: h.mint,
      repo: h.repo,
      watchers: { mintOperationWatcher: {} },
      webSocketFactory: () => socket,
      subscriptions: { fastPollingIntervalMs: 60_000, slowPollingIntervalMs: 60_000 },
    });
    const quotes = await started.promise;
    socket.emit('open');
    const subId = socket.requests[0]!.params.subId;
    const notify = (payload: Record<string, unknown>) =>
      socket.emit('message', {
        data: JSON.stringify({ jsonrpc: '2.0', method: 'subscribe', params: { subId, payload } }),
      });
    return { notify, respond: () => response.resolve(Response.json(quotes)) };
  }

  function updated(quoteId = 'a') {
    return new Promise<void>((resolve) => {
      const off = h.coco.on('mint-quote:updated', (event) => {
        if (event.quoteId !== quoteId) return;
        off();
        resolve();
      });
    });
  }

  it('lets advancing WebSocket accounting renew verification only after this session has checked the quote', async () => {
    const remote = await fund('a', 0);
    const { notify, respond } = await watch();
    const deposit = async (amount: number) => {
      remote.amountPaid += amount;
      const applied = updated();
      notify(h.mint.quoteResponse('a'));
      await applied;
    };
    try {
      h.mint.quoteCheckBehavior = 'unavailable';
      await deposit(10);
      await expect(prepare(4)).rejects.toMatchObject({ status: 503 });
      h.mint.quoteCheckBehavior = 'ok';
      await h.coco.quotes.mint.refresh(ref());

      elapsed = 31_000;
      await deposit(2);
      h.mint.quoteCheckBehavior = 'unavailable';
      const pending = await prepare(4);
      h.mint.quoteCheckBehavior = 'ok';
      expect((await h.coco.ops.mint.execute(pending)).state).toBe('finalized');

      // The payment arrived before issuance but its notification was delivered after settlement.
      const applied = updated();
      notify({ ...h.mint.quoteResponse('a'), amount_paid: 13, amount_issued: 0 });
      await applied;
      h.mint.quoteCheckBehavior = 'unavailable';
      await expect(prepare(9)).rejects.toMatchObject({ status: 503 });
      expect(await h.coco.ops.mint.listInFlight()).toEqual([]);
    } finally {
      respond();
    }
  });

  it('does not renew on WebSocket metadata alone', async () => {
    const remote = await fund();
    const { notify, respond } = await watch();
    try {
      remote.amountPaid++;
      h.mint.checkQuoteResponse = (quote) => Response.json({ ...quote, updated_at: 20 });
      await h.coco.quotes.mint.refresh(ref());
      elapsed = 29_999;
      const applied = updated();
      notify({ ...h.mint.quoteResponse('a'), updated_at: 21, expiry: remote.expiry + 60 });
      await applied;
      elapsed = 30_000;
      h.mint.quoteCheckBehavior = 'unavailable';
      await expect(prepare(11)).rejects.toMatchObject({ status: 503 });
    } finally {
      respond();
    }
  });

  it('uses an individual watcher poll when the mint does not advertise NUT-29', async () => {
    await h.dispose();
    h = await createBatchMintHarness({ mint: h.mint, nut29: null });
    const remote = await fund();
    remote.amountPaid++;
    await h.dispose();
    const started = Promise.withResolvers<Record<string, unknown>>();
    const response = Promise.withResolvers<Response>();
    h.mint.checkQuoteResponse = (quote) => {
      started.resolve(quote);
      return response.promise;
    };
    h = await createBatchMintHarness({
      mint: h.mint,
      repo: h.repo,
      watchers: { mintOperationWatcher: {} },
      webSocketFactory: () => new ControlledSocket(),
      subscriptions: { fastPollingIntervalMs: 60_000, slowPollingIntervalMs: 60_000 },
    });
    const reply = await started.promise;
    const applied = updated();
    response.resolve(Response.json(reply));
    await applied;
    h.mint.quoteCheckBehavior = 'unavailable';
    expect((await prepare(11)).state).toBe('pending');
    expect(polls()).toHaveLength(1);
  });

  it('uses the individual verified results of a watcher batch, including unchanged accounting', async () => {
    await fund();
    const b = await fund('b');
    b.amountPaid = 12;
    const { respond } = await watch();
    const applied = updated('b');
    respond();
    await applied;
    h.mint.quoteCheckBehavior = 'unavailable';
    expect((await batch()).state).toBe('finalized');
    expect(h.mint.batchRequests[0]?.quote_amounts).toEqual([10, 12]);
  });

  it('does not revalidate a settled quote with a delayed watcher poll from before issuance', async () => {
    await fund();
    const b = await fund('b');
    b.amountPaid++;
    const { respond } = await watch();
    const applied = updated('b');
    try {
      expect((await h.coco.ops.mint.execute(await prepare(4))).state).toBe('finalized');
    } finally {
      respond();
      await applied;
    }
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(6)).rejects.toMatchObject({ status: 503 });
  });

  it('shares one successful admission poll between competing draws but grants only one reservation', async () => {
    await fund();
    const results = await Promise.allSettled([prepare(4), prepare(6)]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')?.reason).toMatchObject({
      reason: 'quote_busy',
    });
    expect(polls()).toHaveLength(1);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(1);
  });

  it('discards a failed shared check and lets a later preparation retry', async () => {
    await fund();
    const before = await counter();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    h.mint.checkQuoteResponse = () => {
      started.resolve();
      return response.promise;
    };
    const draws = Promise.allSettled([prepare(4), prepare(6)]);
    await started.promise;
    // Let both memory-repository preflights finish while the transport is still blocked.
    await new Promise<void>((resolve) => setImmediate(resolve));
    response.resolve(Response.json({ error: 'unavailable' }, { status: 503 }));
    expect(await draws).toMatchObject([
      { status: 'rejected', reason: { status: 503 } },
      { status: 'rejected', reason: { status: 503 } },
    ]);
    expect(polls()).toHaveLength(1);
    expect(await counter()).toBe(before);
    expect(await h.coco.ops.mint.listInFlight()).toEqual([]);
    h.mint.checkQuoteResponse = undefined;
    expect((await prepare(7)).state).toBe('pending');
    expect(polls()).toHaveLength(2);
  });

  it('does not renew on an older version, conflicting or invalid counters, or a mismatched reply', async () => {
    const remote = await fund('a', 9);
    remote.amountPaid = 10;
    const refresh = () => h.coco.quotes.mint.refresh(ref());
    h.mint.checkQuoteResponse = (quote) => Response.json({ ...quote, updated_at: 20 });
    const valid = await refresh();
    expect(valid.remoteUpdatedAt).toBe(20);
    elapsed = 20_000;
    for (const fields of [
      { updated_at: 19 },
      { updated_at: 20, amount_issued: 4 },
      { updated_at: 21, amount_paid: 8 },
      { updated_at: 21, amount_issued: 12 },
    ]) {
      h.mint.checkQuoteResponse = (quote) => Response.json({ ...quote, ...fields });
      expect(await refresh()).toEqual(valid);
    }
    for (const fields of [
      { quote: 'other' },
      { request: 'different' },
      { unit: 'usd' },
      { method: method === 'bolt12' ? 'onchain' : 'bolt12' },
    ]) {
      h.mint.checkQuoteResponse = (quote) => Response.json({ ...quote, ...fields });
      await expect(refresh()).rejects.toThrow();
    }
    elapsed = 30_000;
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(10)).rejects.toMatchObject({ status: 503 });
    expect(await h.coco.quotes.mint.get(ref())).toEqual(valid);
    expect(await h.coco.quotes.mint.get(ref('other'))).toBeNull();
    expect(await h.coco.ops.mint.listInFlight()).toEqual([]);
  });

  it('does not let a create reply reuse a stored identity with a different request or lock', async () => {
    await fund();
    const stored = await h.coco.quotes.mint.get(ref());
    h.mint.createQuoteResponse = (quote) =>
      Response.json({ ...quote, quote: 'a', amount_paid: 10 });
    await expect(h.coco.quotes.mint.create({ mintUrl: h.mint.mintUrl, method })).rejects.toThrow();
    expect(await h.coco.quotes.mint.get(ref())).toEqual(stored);
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(10)).rejects.toMatchObject({ status: 503 });
  });

  it('requires verification again if the stored accounting has changed independently', async () => {
    const remote = await fund();
    await h.coco.quotes.mint.refresh(ref());
    remote.amountPaid = 15;
    await h.persist('a');
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(15)).rejects.toMatchObject({ status: 503 });
  });

  it('ignores a poll started before local issuance even when its accounting is unchanged', async () => {
    await fund();
    const pending = await prepare(4);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.mint.onQuoteChecked = () => {
      h.mint.onQuoteChecked = undefined;
      started.resolve();
      return release.promise;
    };
    const late = h.coco.quotes.mint.refresh(ref());
    await started.promise;
    try {
      expect((await h.coco.ops.mint.execute(pending)).state).toBe('finalized');
    } finally {
      release.resolve();
      await late;
    }

    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(6)).rejects.toMatchObject({ status: 503 });
    expect(await h.coco.ops.mint.listInFlight()).toEqual([]);
    h.mint.quoteCheckBehavior = 'ok';
    await h.coco.quotes.mint.refresh(ref());
    h.mint.quoteCheckBehavior = 'unavailable';
    expect((await prepare(6)).state).toBe('pending');
  });

  it('does not extend the window with an older HTTP request that finishes last', async () => {
    await fund();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.mint.onQuoteChecked = () => {
      h.mint.onQuoteChecked = undefined;
      started.resolve();
      return release.promise;
    };
    const old = h.coco.quotes.mint.refresh(ref());
    await started.promise;
    try {
      await h.coco.quotes.mint.refresh(ref());
      elapsed = 29_999;
    } finally {
      release.resolve();
      await old;
    }
    elapsed = 30_000;
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(10)).rejects.toMatchObject({ status: 503 });
  });

  it('renews an identical versioned reply without a write or an event, only within the session', async () => {
    const remote = await fund();
    remote.amountPaid++;
    h.mint.checkQuoteResponse = (quote) => Response.json({ ...quote, updated_at: 20 });
    const valid = await h.coco.quotes.mint.refresh(ref());
    const updates: string[] = [];
    h.coco.on('mint-quote:updated', ({ quoteId }) => {
      updates.push(quoteId);
    });
    elapsed = 20_000;
    expect(await h.coco.quotes.mint.refresh(ref())).toEqual(valid);
    elapsed = 40_000;
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(12)).rejects.toMatchObject({ reason: 'insufficient_balance' });
    expect(updates).toEqual([]);
    expect(polls()).toHaveLength(2);
    await h.dispose();
    h = await createBatchMintHarness({ mint: h.mint, repo: h.repo });
    await expect(prepare(11)).rejects.toMatchObject({ status: 503 });
  });

  it('renews on explicit checks including unchanged replies and still polls at execution', async () => {
    const remote = await fund();
    const alias = { ...ref(), mintUrl: h.mint.mintUrl + '/' };
    await h.coco.quotes.mint.refresh(alias);
    elapsed = 20_000;
    await h.coco.quotes.mint.refresh(ref());
    elapsed = 45_000;
    const pending = await h.coco.ops.mint.prepare({ quote: alias, amount: 10 });
    expect(polls()).toHaveLength(2);
    remote.amountIssued = 1;
    expect(await h.coco.ops.mint.execute(pending)).toEqual(pending);
    expect(polls()).toHaveLength(3);
  });

  it('uses the creation response until expiry, then finds a payment even when the stored balance is zero', async () => {
    const quote = await h.coco.quotes.mint.create({ mintUrl: h.mint.mintUrl, method });
    h.mint.quotes.get(quote.quoteId)!.amountPaid = 7;
    await expect(prepare(7, quote.quoteId)).rejects.toMatchObject({
      reason: 'insufficient_balance',
    });
    expect(polls(quote.quoteId)).toHaveLength(0);
    elapsed = 30_000;
    expect((await prepare(7, quote.quoteId)).state).toBe('pending');
    expect(polls(quote.quoteId)).toHaveLength(1);
  });

  it('uses a cold poll for less than 30 seconds and renews on unchanged accounting without a write or event', async () => {
    await fund();
    const before = await h.coco.quotes.mint.get(ref());
    const updates: string[] = [];
    h.coco.on('mint-quote:updated', ({ quoteId }) => {
      updates.push(quoteId);
    });
    const tooMuch = () =>
      expect(prepare(11)).rejects.toMatchObject({ reason: 'insufficient_balance' });
    await tooMuch();
    expect(polls()).toHaveLength(1);
    elapsed = 29_999;
    await tooMuch();
    expect(polls()).toHaveLength(1);
    elapsed = 30_000;
    await tooMuch();
    expect(polls()).toHaveLength(2);
    elapsed = 59_999;
    expect((await prepare(10)).state).toBe('pending');
    expect(polls()).toHaveLength(2);
    expect(await h.coco.quotes.mint.get(ref())).toEqual(before);
    expect(updates).toEqual([]);
  });
});
