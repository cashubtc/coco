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

  async function restart(options: Parameters<typeof createBatchMintHarness>[0] = {}) {
    await h.dispose();
    h = await createBatchMintHarness({ mint: h.mint, repo: h.repo, ...options });
  }

  async function runProcessor(batchMintQuotes = true, seedGetter?: () => Promise<Uint8Array>) {
    await restart({
      processors: { mintOperationProcessor: { processIntervalMs: 5, batchMintQuotes } },
      seedGetter,
    });
    await h.coco.waitForMintOperationProcessor();
  }

  const ref = (quoteId = 'a') => ({ mintUrl: h.mint.mintUrl, method, quoteId });
  const fund = (quote = 'a', amountPaid = 10) =>
    h.quote({ quote, method, amountPaid, pubkey: ownedKey.publicKeyHex });
  const prepare = (amount: number, quoteId = 'a') =>
    h.coco.ops.mint.prepare({ quote: ref(quoteId), amount });
  const polls = (quoteId = 'a') =>
    h.mint.requests.filter(({ path }) => path === `/v1/mint/quote/${method}/${quoteId}`);
  const counter = async () =>
    (await h.repo.counterRepository.getCounter(h.mint.mintUrl, h.mint.keysetId()))?.counter;
  const batch = (a?: number, b?: number) =>
    h.coco.ops.mint.batch.execute({
      mintUrl: h.mint.mintUrl,
      method,
      members: [
        { quoteId: 'a', amount: a },
        { quoteId: 'b', amount: b },
      ],
    });
  const unavailable = () => Response.json({ error: 'unavailable' }, { status: 503 });
  const failSecond = (quote: Record<string, unknown>) =>
    quote.quote === 'b' ? unavailable() : Response.json(quote);
  const refresh = () => h.coco.quotes.mint.refresh(ref());
  const expectUnavailable = async (amount: number) => {
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(amount)).rejects.toMatchObject({ status: 503 });
  };

  it('keeps matching quote IDs and accounting at different mints independent', async () => {
    await fund();
    const stored = await refresh();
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
      await runProcessor(false, async () => {
        if (polls().length === 1) {
          elapsed = 30_000;
          remote.amountIssued = issued;
        }
        return new Uint8Array(64).fill(5);
      });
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
    h.mint.checkQuoteResponse = failSecond;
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
    h.mint.checkQuoteResponse = failSecond;
    await runProcessor();
    expect(h.mint.batchRequests).toMatchObject([{ quotes: ['a', 'c'], quote_amounts: [6, 10] }]);
    expect(polls('b')).toHaveLength(1);
    expect(await h.coco.ops.mint.listByQuote(ref('b'))).toEqual([]);
    expect(await h.coco.ops.mint.batch.listByQuote(ref('b'))).toEqual([]);
  });

  it('checks again after a definitive rejection releases the quote', async () => {
    await fund();
    h.mint.mintRejections.push({ code: 12002 });
    expect((await h.coco.ops.mint.execute(await prepare(4))).state).toBe('failed');
    await expectUnavailable(4);
  });

  it('defers a member whose check expires and fails after automatic grouping', async () => {
    await fund();
    await fund('b');
    h.mint.checkQuoteResponse = (quote) => {
      if (quote.quote === 'b') elapsed = 30_000;
      if (quote.quote === 'a' && elapsed === 30_000) return unavailable();
      return Response.json(quote);
    };
    await runProcessor();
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
    await refresh();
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
      const operation = await batch(4, 5);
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

  async function watch(mode: 'single' | 'batch' = 'batch') {
    const socket = new ControlledSocket();
    const started = Promise.withResolvers<unknown>();
    const response = Promise.withResolvers<Response>();
    const intercept = (reply: unknown) => {
      started.resolve(reply);
      return response.promise;
    };
    if (mode === 'single') h.mint.checkQuoteResponse = intercept;
    else h.mint.checkBatchResponse = intercept;
    await restart({
      watchers: { mintOperationWatcher: {} },
      webSocketFactory: () => socket,
      subscriptions: { fastPollingIntervalMs: 60_000, slowPollingIntervalMs: 60_000 },
    });
    const quotes = await started.promise;
    socket.emit('open');
    const subId = socket.requests[0]!.params.subId;
    const notify = async (changes: Record<string, unknown> = {}) => {
      const applied = updated();
      const payload = { ...h.mint.quoteResponse('a'), ...changes };
      socket.emit('message', {
        data: JSON.stringify({ jsonrpc: '2.0', method: 'subscribe', params: { subId, payload } }),
      });
      await applied;
    };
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
    try {
      h.mint.quoteCheckBehavior = 'unavailable';
      remote.amountPaid = 10;
      await notify();
      await expect(prepare(4)).rejects.toMatchObject({ status: 503 });
      h.mint.quoteCheckBehavior = 'ok';
      await refresh();

      elapsed = 31_000;
      remote.amountPaid = 12;
      await notify();
      h.mint.quoteCheckBehavior = 'unavailable';
      const pending = await prepare(4);
      h.mint.quoteCheckBehavior = 'ok';
      expect((await h.coco.ops.mint.execute(pending)).state).toBe('finalized');

      // The payment arrived before issuance but its notification was delivered after settlement.
      await notify({ amount_paid: 13, amount_issued: 0 });
      await expectUnavailable(9);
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
      await refresh();
      elapsed = 29_999;
      await notify({ updated_at: 21, expiry: remote.expiry + 60 });
      elapsed = 30_000;
      await expectUnavailable(11);
    } finally {
      respond();
    }
  });

  it('uses an individual watcher poll when the mint does not advertise NUT-29', async () => {
    await restart({ repo: undefined, nut29: null });
    const remote = await fund();
    remote.amountPaid++;
    const { respond } = await watch('single');
    const applied = updated();
    respond();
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
    await expectUnavailable(6);
  });

  it.each([200, 503])('shares one HTTP %i check between competing draws', async (status) => {
    await fund();
    const before = await counter();
    h.mint.checkQuoteResponse = async (quote) => {
      // Let both memory-repository preflights finish before the transport replies.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return status === 200 ? Response.json(quote) : unavailable();
    };
    const results = await Promise.allSettled([prepare(4), prepare(6)]);
    expect(polls()).toHaveLength(1);
    if (status === 200) {
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((result) => result.status === 'rejected')?.reason).toMatchObject({
        reason: 'quote_busy',
      });
      expect(await h.coco.ops.mint.listInFlight()).toHaveLength(1);
    } else {
      for (const result of results)
        expect(result).toMatchObject({ status: 'rejected', reason: { status: 503 } });
      expect(await counter()).toBe(before);
      expect(await h.coco.ops.mint.listInFlight()).toEqual([]);
      h.mint.checkQuoteResponse = undefined;
      expect((await prepare(7)).state).toBe('pending');
      expect(polls()).toHaveLength(2);
    }
  });

  it('does not renew on an older version, conflicting or invalid counters, or a mismatched reply', async () => {
    const remote = await fund('a', 9);
    remote.amountPaid = 10;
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
    await expectUnavailable(10);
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
    await expectUnavailable(10);
  });

  it('requires verification again if the stored accounting has changed independently', async () => {
    const remote = await fund();
    await refresh();
    remote.amountPaid = 15;
    await h.persist('a');
    await expectUnavailable(15);
  });

  // The fake captures the original counters before running the hook and replying to the request.
  function duringNextPoll(work: () => Promise<void>) {
    h.mint.onQuoteChecked = async () => {
      h.mint.onQuoteChecked = undefined;
      await work();
    };
  }

  it('ignores a poll started before local issuance even when its accounting is unchanged', async () => {
    await fund();
    const pending = await prepare(4);
    duringNextPoll(async () => {
      expect((await h.coco.ops.mint.execute(pending)).state).toBe('finalized');
    });
    await refresh();
    await expectUnavailable(6);
    expect(await h.coco.ops.mint.listInFlight()).toEqual([]);
    h.mint.quoteCheckBehavior = 'ok';
    await refresh();
    h.mint.quoteCheckBehavior = 'unavailable';
    expect((await prepare(6)).state).toBe('pending');
  });

  it('does not extend the window with an older HTTP request that finishes last', async () => {
    await fund();
    duringNextPoll(async () => {
      await refresh();
      elapsed = 29_999;
    });
    await refresh();
    elapsed = 30_000;
    await expectUnavailable(10);
  });

  it.each([undefined, 20])(
    'renews unchanged accounting with updated_at %s without writing or publishing',
    async (updated_at) => {
      const remote = await fund('a', 9);
      remote.amountPaid++;
      h.mint.checkQuoteResponse = (quote) => Response.json({ ...quote, updated_at });
      const valid = await refresh();
      expect(valid.remoteUpdatedAt).toBe(updated_at ?? null);
      const updates: string[] = [];
      h.coco.on('mint-quote:updated', ({ quoteId }) => {
        updates.push(quoteId);
      });
      elapsed = 20_000;
      expect(await refresh()).toEqual(valid);
      elapsed = 40_000;
      h.mint.quoteCheckBehavior = 'unavailable';
      await expect(prepare(11)).rejects.toMatchObject({ reason: 'insufficient_balance' });
      expect(updates).toEqual([]);
      expect(polls()).toHaveLength(2);
      await restart();
      await expect(prepare(10)).rejects.toMatchObject({ status: 503 });
    },
  );

  it('renews on explicit checks including unchanged replies and still polls at execution', async () => {
    const remote = await fund();
    const alias = { ...ref(), mintUrl: h.mint.mintUrl + '/' };
    await h.coco.quotes.mint.refresh(alias);
    elapsed = 20_000;
    await refresh();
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

  it('reuses a cold poll for less than 30 seconds, including after an unchanged reply', async () => {
    await fund();
    const before = await h.coco.quotes.mint.get(ref());
    for (const [at, checks] of [
      [0, 1],
      [29_999, 1],
      [30_000, 2],
    ] as const) {
      elapsed = at;
      await expect(prepare(11)).rejects.toMatchObject({ reason: 'insufficient_balance' });
      expect(polls()).toHaveLength(checks);
    }
    elapsed = 59_999;
    expect((await prepare(10)).state).toBe('pending');
    expect(polls()).toHaveLength(2);
    expect(await h.coco.quotes.mint.get(ref())).toEqual(before);
  });
});
