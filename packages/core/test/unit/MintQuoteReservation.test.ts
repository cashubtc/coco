import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';

describe.each(['bolt12', 'onchain'] as const)('One reservation per %s quote', (method) => {
  let h: BatchMintHarness;
  let onUnlock: (() => void) | undefined;
  beforeEach(async () => {
    onUnlock = undefined;
    h = await createBatchMintHarness({ onUnlock: () => onUnlock?.() });
  });
  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });
  const ref = (quoteId = 'a') => ({ mintUrl: h.mint.mintUrl, method, quoteId });
  const fund = (quote = 'a', amountPaid = 10, amountIssued = 0) =>
    h.quote({ quote, method, amountPaid, amountIssued, pubkey: ownedKey.publicKeyHex });
  const prepare = (amount: number, quoteId = 'a') =>
    h.coco.ops.mint.prepare({ quote: ref(quoteId), amount });
  const polls = (quoteId = 'a') =>
    h.mint.requests.filter(({ path }) => path === `/v1/mint/quote/${method}/${quoteId}`).length;
  const unavailable = () => new Response(null, { status: 503 });
  const expectRecheck = async (amount: number, quoteId = 'a') => {
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(amount, quoteId)).rejects.toMatchObject({ status: 503 });
    h.mint.quoteCheckBehavior = 'ok';
  };
  const batch = (amount?: number) =>
    h.coco.ops.mint.batch.execute({
      mintUrl: h.mint.mintUrl,
      method,
      members: [{ quoteId: 'b' }, { quoteId: 'a', amount }],
    });
  const submissions = () => h.mint.requests.filter((r) => r.path === `/v1/mint/${method}`);
  const counter = async () =>
    (await h.repo.counterRepository.getCounter(h.mint.mintUrl, h.mint.keysetId()))?.counter;
  const enable = async (batchMintQuotes = false, autoClaimMintQuotes = true) => {
    await h.dispose();
    h = await createBatchMintHarness({
      repo: h.repo,
      mint: h.mint,
      onUnlock: () => onUnlock?.(),
      processors: {
        mintOperationProcessor: { processIntervalMs: 5, batchMintQuotes, autoClaimMintQuotes },
      },
    });
    await h.coco.waitForMintOperationProcessor();
  };

  it('shares a failed check and admits only one competing draw on retry', async () => {
    await fund();
    const before = await counter();
    const draws = () => Promise.allSettled([prepare(4), prepare(6)]);
    // Keep the HTTP response pending until both repository reads have completed.
    h.mint.onQuoteChecked = () => new Promise<void>((resolve) => setImmediate(resolve));
    h.mint.checkQuoteResponse = unavailable;
    for (const result of await draws())
      expect(result).toMatchObject({ status: 'rejected', reason: { status: 503 } });
    expect(polls()).toBe(1);
    expect(await counter()).toBe(before);
    expect(await h.coco.ops.mint.listInFlight()).toEqual([]);

    h.mint.checkQuoteResponse = undefined;
    expect((await draws()).map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(polls()).toBe(2);
  });

  const checks = () =>
    h.mint.requests
      .filter(({ path }) => path.startsWith('/v1/mint/quote/'))
      .map(({ path, body }) =>
        path === `/v1/mint/quote/${method}/check` ? (body as { quotes: string[] }).quotes : path,
      );

  it('skips the check while every member is fresh', async () => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    for (const id of ['a', 'b']) {
      await fund(id);
      await h.coco.quotes.mint.refresh(ref(id));
    }
    clock.mockReturnValue(29_999);
    h.mint.quoteCheckBehavior = 'unavailable';
    expect((await batch()).state).toBe('finalized');
    expect(checks()).toEqual([`/v1/mint/quote/${method}/a`, `/v1/mint/quote/${method}/b`]);
  });

  it('refreshes both members at the first expiry, timing a slow response on receipt', async () => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    await fund();
    const b = await fund('b');
    await fund('unrelated');
    await h.coco.quotes.mint.refresh(ref());
    clock.mockReturnValue(1);
    await h.coco.quotes.mint.refresh(ref('b'));
    b.amountIssued = 4;
    clock.mockReturnValue(30_000);
    h.mint.onQuoteChecked = () => {
      clock.mockReturnValue(65_000);
    };
    const operation = await batch();
    expect(operation.state).toBe('finalized');
    expect(checks().slice(2)).toEqual([['b', 'a']]);
    expect(h.mint.batchRequests[0]?.quote_amounts).toEqual([6, 10]);
  });

  it('renews the entire group once when one fresh check expires during unlock', async () => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    for (const id of ['a', 'b']) {
      await fund(id);
      await h.coco.quotes.mint.refresh(ref(id));
      clock.mockReturnValue(1);
    }
    onUnlock = () => {
      clock.mockReturnValue(30_000);
    };
    expect((await batch()).state).toBe('finalized');
    expect(checks().slice(2)).toEqual([['b', 'a']]);
  });

  it('stops if even the renewal expires before admission', async () => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    const a = await fund();
    await fund('b');
    const before = await counter();
    onUnlock = () => {
      clock.mockReturnValue(30_000);
      a.amountPaid++;
    };
    h.coco.on('mint-quote:updated', () => {
      clock.mockReturnValue(60_000);
    });
    await expect(batch()).rejects.toThrow('expired during preparation');
    expect(checks()).toEqual([
      ['b', 'a'],
      ['b', 'a'],
    ]);
    expect(await counter()).toBe(before);
    expect(await h.coco.ops.mint.batch.listInFlight()).toEqual([]);
    expect(h.mint.batchRequests).toEqual([]);
  });

  it.each([
    'unavailable',
    'missing',
    'duplicate',
    'unrelated',
    'malformed',
    'identity',
    'accounting',
  ])(
    'rejects a batch with a %s reply before allocation or partial publication',
    async (failure) => {
      await fund();
      const b = await fund('b');
      b.amountPaid++;
      const before = await counter();
      h.mint.checkQuoteBatchResponse = ([first, last]) => {
        switch (failure) {
          case 'unavailable':
            return unavailable();
          case 'missing':
            return Response.json([first]);
          case 'duplicate':
            return Response.json([first, first]);
          case 'unrelated':
            return Response.json([first, { ...last, quote: 'elsewhere' }]);
          case 'malformed':
            return Response.json([first, { ...last, pubkey: '' }]);
          case 'identity':
            return Response.json([first, { ...last, request: 'different' }]);
          case 'accounting':
            return Response.json([first, { ...last, amount_issued: 11 }]);
        }
      };
      if (failure === 'unavailable') await expect(batch()).rejects.toMatchObject({ status: 503 });
      else await expect(batch()).rejects.toThrow();
      expect(checks()).toEqual([['b', 'a']]);
      expect((await h.coco.quotes.mint.get(ref('b')))?.amountPaid.toNumber()).toBe(10);
      expect(await counter()).toBe(before);
      for (const id of ['a', 'b'])
        expect(await h.coco.ops.mint.batch.listByQuote(ref(id))).toEqual([]);
      expect(h.mint.batchRequests).toEqual([]);
    },
  );

  it.each(['initial', 'renewal'])(
    'defers the whole automatic group on %s check failure',
    async (phase) => {
      using clock = spyOn(performance, 'now').mockReturnValue(0);
      for (const id of ['a', 'b', 'c']) await fund(id);
      // The initial check can itself publish an update. A failed renewal must still defer everyone.
      h.mint.quotes.get('a')!.amountPaid++;
      const before = await counter();
      onUnlock = () => {
        clock.mockReturnValue(30_000);
      };
      h.mint.checkQuoteBatchResponse = () => {
        if (phase === 'initial' || checks().length === 2) return unavailable();
      };
      await enable(true);
      const ids = ['a', 'b', 'c'];
      expect(checks()).toEqual(phase === 'initial' ? [ids] : [ids, ids]);
      expect(await counter()).toBe(before);
      expect(h.mint.batchRequests).toEqual([]);
      expect(submissions()).toEqual([]);
      for (const id of ids) {
        expect(await h.coco.ops.mint.listByQuote(ref(id))).toEqual([]);
        expect(await h.coco.ops.mint.batch.listByQuote(ref(id))).toEqual([]);
      }
    },
  );

  it.each([4, 10])(
    'reassesses a verified group after %i sats of outside issuance',
    async (issued) => {
      const a = await fund();
      await fund('b');
      a.amountIssued = issued;
      await enable(true);
      expect(checks()[0]).toEqual(['a', 'b']);
      expect(h.mint.batchRequests.map((r) => r.quote_amounts)).toEqual(
        issued === 10 ? [] : [[6, 10]],
      );
      expect(submissions().map((r) => (r.body as { quote: string }).quote)).toEqual(
        issued === 10 ? ['b'] : [],
      );
      expect(a.amountIssued).toBe(10);
    },
  );

  it.each(['issuance', 'replay', 'restore'])('rechecks members after %s', async (path) => {
    for (const id of ['a', 'b', 'c']) await fund(id);
    await h.coco.quotes.mint.refresh(ref('c'));
    if (path === 'replay') h.mint.batchBehaviors.push('network');
    if (path === 'restore') h.mint.batchBehaviors.push('issue-then-drop', { code: 11003 });
    const operation = await batch(4);
    if (path !== 'issuance') await h.coco.ops.mint.batch.recovery.run();
    expect((await h.coco.ops.mint.batch.get(operation.id))?.state).toBe('finalized');
    await expectRecheck(6);
    await expectRecheck(1, 'b');
    h.mint.quoteCheckBehavior = 'unavailable';
    expect((await prepare(10, 'c')).state).toBe('pending');
  });

  it('rejects a later busy member without allocating or reserving any other member', async () => {
    const remote = await fund();
    await fund('b');
    const pending = await prepare(6);
    const before = await counter();
    remote.amountPaid += 2;
    const updated = await h.coco.quotes.mint.refresh(ref());
    expect(updated.amountPaid.toNumber()).toBe(12);
    expect(await h.coco.ops.mint.listInFlight()).toEqual([pending]);
    await expect(batch(4)).rejects.toMatchObject({ reason: 'standalone_operation', quoteId: 'a' });
    expect(await h.coco.ops.mint.batch.listByQuote(ref('b'))).toEqual([]);
    expect(await counter()).toBe(before);
    expect(h.eventNames()).toEqual(['mint-op:pending']);
    expect(h.mint.batchRequests).toEqual([]);
    expect((await h.coco.ops.mint.prepare({ quote: ref('b'), amount: 10 })).state).toBe('pending');
  });

  it('releases all members when a storage fault prevents the first batch dispatch', async () => {
    await fund();
    await fund('b');
    const keys = h.repo.keyRingRepository;
    const readKey = keys.getPersistedKeyPair.bind(keys);
    h.coco.on('batch-mint-op:executing', () => {
      // Admission already checked the keys. Fail their next read, needed for signing.
      keys.getPersistedKeyPair = async () => {
        keys.getPersistedKeyPair = readKey;
        throw new Error('Key storage unavailable');
      };
    });
    const operation = await batch();
    expect(operation.state).toBe('failed');
    expect(h.mint.batchRequests).toHaveLength(0);
    expect(h.eventNames()).toEqual(['batch-mint-op:executing', 'batch-mint-op:failed']);
    for (const { quoteId } of operation.members) {
      const next = await h.coco.ops.mint.prepare({ quote: ref(quoteId), amount: 10 });
      expect(next.state).toBe('pending');
    }
  });

  it('keeps the original plan pending when another wallet has consumed part of the balance', async () => {
    const remote = await fund();
    const pending = await prepare(8);
    remote.amountIssued = 4;
    expect((await h.coco.ops.mint.execute(pending.id)).state).toBe('pending');
    await expect(prepare(2)).rejects.toMatchObject({ reason: 'quote_busy' });
    expect(submissions()).toHaveLength(0);
    expect((await h.coco.quotes.mint.get(ref()))?.amountIssued.toNumber()).toBe(4);
    remote.amountPaid += 2;
    expect((await h.coco.ops.mint.execute(pending.id)).state).toBe('finalized');
    expect(submissions()).toHaveLength(1);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(0);
  });

  it('rejects a changed payment request before dispatch or admission of a remainder', async () => {
    const remote = await fund();
    const pending = await prepare(6);
    const request = remote.request;
    remote.request = 'different-request';
    await expect(h.coco.ops.mint.execute(pending.id)).rejects.toThrow('changed identity');
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('pending');
    expect(submissions()).toHaveLength(0);

    remote.request = request;
    expect((await h.coco.ops.mint.execute(pending.id)).state).toBe('finalized');
    const before = await counter();
    remote.request = 'different-request';
    await expect(prepare(4)).rejects.toThrow('changed identity');
    expect((await h.coco.quotes.mint.get(ref()))?.request).toBe(request);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(0);
    expect(await counter()).toBe(before);
    expect(submissions()).toHaveLength(1);
  });

  it('checks a possible remainder after outside issuance before allocating another plan', async () => {
    const remote = await fund('a', 50, 20);
    const first = await prepare(30);
    await h.coco.ops.mint.execute(first.id);
    const before = await counter();
    expect(remote.amountIssued).toBe(50);
    expect((await h.coco.quotes.mint.get(ref()))?.amountIssued.toNumber()).toBe(20);
    await expectRecheck(20);
    remote.amountIssued = 19;
    await expect(prepare(20)).rejects.toThrow('stale or conflicting');
    remote.amountIssued = 50;
    await fund('b');
    await expect(batch(20)).rejects.toMatchObject({ reason: 'unclaimable' });
    const count = h.mint.requests.length;
    await expect(prepare(20)).rejects.toMatchObject({ reason: 'insufficient_balance' });
    expect(h.mint.requests).toHaveLength(count);
    expect(await counter()).toBe(before);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(0);
    expect((await h.coco.ops.mint.listByQuote(ref())).map((op) => op.id)).toEqual([first.id]);
  });

  it('rejects a remainder checked before a competing settlement', async () => {
    await fund('a', 30);
    await h.coco.ops.mint.execute(await prepare(10));
    // The outstanding poll returns the same counters that the winner observed before settling.
    // The locally finalized amount changes even though the canonical observation does not.
    h.mint.onQuoteChecked = async () => {
      h.mint.onQuoteChecked = undefined;
      // An explicit check can complete independently of the outstanding admission poll.
      await h.coco.quotes.mint.refresh(ref());
      await h.coco.ops.mint.execute(await prepare(10));
    };
    await expect(prepare(10)).rejects.toMatchObject({ reason: 'insufficient_balance' });
    expect(submissions()).toHaveLength(2);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(0);
    expect((await h.coco.quotes.mint.get(ref()))?.amountIssued.toNumber()).toBe(20);
    expect((await prepare(10)).state).toBe('pending');
  });

  it('renews a delayed batch response across settlement and rechecks local issuance', async () => {
    await fund('a', 30);
    await fund('b');
    h.mint.onQuoteChecked = async () => {
      h.mint.onQuoteChecked = undefined;
      // The standalone check and settlement run while the original NUT-29 reply is in flight.
      await h.coco.ops.mint.execute(await prepare(10));
    };
    await expect(batch(10)).rejects.toMatchObject({ reason: 'unclaimable', quoteId: 'a' });
    expect(checks()).toEqual([
      ['b', 'a'],
      `/v1/mint/quote/${method}/a`,
      `/v1/mint/quote/${method}/a`,
      ['b', 'a'],
    ]);
    expect(h.mint.batchRequests).toEqual([]);
    expect((await h.coco.quotes.mint.get(ref()))?.amountIssued.toNumber()).toBe(10);
    expect((await batch(10)).state).toBe('finalized');
    expect(checks()).toHaveLength(4);
  });

  it('rechecks after manual settlement when the processor has already consumed the payment', async () => {
    const remote = await fund();
    const pending = await prepare(10);
    // Keep the plan pending at startup. A quiet local refresh then enables explicit execution.
    remote.amountIssued = 1;
    await enable();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('pending');
    remote.amountPaid++;
    await h.persist('a');
    h.mint.onMintIssued = async () => {
      h.mint.onMintIssued = undefined;
      remote.amountPaid += 4;
      await h.coco.quotes.mint.refresh(ref());
      await h.coco.waitForMintOperationProcessor();
      expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('executing');
      expect(submissions()).toHaveLength(1);
    };
    expect((await h.coco.ops.mint.execute(pending.id)).state).toBe('finalized');
    await h.coco.waitForMintOperationProcessor();
    expect(submissions()).toHaveLength(2);
    expect((await h.coco.ops.mint.listByQuote(ref())).map((op) => op.amount.toNumber())).toEqual([
      10, 4,
    ]);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(14);
  });

  it('claims a deposit observed during automatic issuance exactly once', async () => {
    await enable();
    const remote = await fund('a', 0);
    h.mint.onMintIssued = async () => {
      h.mint.onMintIssued = undefined;
      remote.amountPaid += 4;
      await h.coco.quotes.mint.refresh(ref());
      await h.coco.quotes.mint.refresh(ref());
      expect(await h.coco.ops.mint.listInFlight()).toHaveLength(1);
    };
    remote.amountPaid = 10;
    await h.coco.quotes.mint.refresh(ref());
    await h.coco.waitForMintOperationProcessor();
    expect(submissions()).toHaveLength(2);
    expect(remote.amountIssued).toBe(14);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(14);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(0);
  });

  it('joins a pending owner when manual execution races automatic execution', async () => {
    await enable();
    await fund();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    h.mint.onMintReceived = async () => {
      h.mint.onMintReceived = undefined;
      started.resolve();
      await finish.promise;
    };
    const pending = await prepare(6);
    await started.promise;
    const manual = h.coco.ops.mint.execute(pending.id);
    await expect(prepare(4)).rejects.toMatchObject({ reason: 'quote_busy' });
    finish.resolve();
    expect((await manual).state).toBe('finalized');
    await h.coco.waitForMintOperationProcessor();
    expect(submissions()).toHaveLength(2);
    expect(
      (await h.coco.ops.mint.listByQuote(ref())).map((op) => op.amount.toNumber()).sort(),
    ).toEqual([4, 6]);
  });

  it('checks again when a definitive rejection releases the quote', async () => {
    await fund();
    h.mint.mintRejections.push({ code: 12002 });
    expect((await h.coco.ops.mint.execute(await prepare(4))).state).toBe('failed');
    await expectRecheck(4);
  });

  it('reassesses all paid value on definitive failure and bounds retries on unchanged evidence', async () => {
    await enable();
    const remote = await fund('a', 0);
    h.mint.onMintReceived = async () => {
      h.mint.onMintReceived = undefined;
      remote.amountPaid += 4;
      await h.coco.quotes.mint.refresh(ref());
    };
    h.mint.mintRejections.push({ code: 12002 }, { code: 12002 }, { code: 12002 });
    remote.amountPaid = 10;
    await h.coco.quotes.mint.refresh(ref());
    await h.coco.waitForMintOperationProcessor();
    expect(submissions()).toHaveLength(2);
    expect(
      (await h.coco.ops.mint.listByQuote(ref())).map((op) => op.amount.toNumber()).sort(),
    ).toEqual([10, 14]);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(0);
    h.mint.mintRejections.length = 0;
    remote.amountPaid++;
    await h.coco.quotes.mint.refresh(ref());
    await h.coco.waitForMintOperationProcessor();
    expect(remote.amountIssued).toBe(15);
    expect(submissions()).toHaveLength(3);
  });

  it('leaves the remainder available after recovery with automatic claiming off', async () => {
    const remote = await fund();
    const pending = await prepare(10);
    h.mint.droppedMintResponses = 1;
    h.mint.restoreBehavior = 'unavailable';
    await expect(h.coco.ops.mint.execute(pending.id)).rejects.toThrow();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('executing');
    remote.amountPaid += 4;
    await h.coco.quotes.mint.refresh(ref());
    h.mint.restoreBehavior = 'all';
    await enable(false, false);
    expect(await h.coco.ops.mint.listInFlight()).toHaveLength(0);
    expect(remote.amountIssued).toBe(10);
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('finalized');
    await enable();
    expect(remote.amountIssued).toBe(14);
    expect(submissions()).toHaveLength(2);
  });

  it('recovers the original draw on restart and automatically claims only the later deposit', async () => {
    const remote = await fund();
    const pending = await prepare(10);
    h.mint.droppedMintResponses = 1;
    h.mint.restoreBehavior = 'unavailable';
    await expect(h.coco.ops.mint.execute(pending.id)).rejects.toThrow();
    remote.amountPaid += 4;
    await h.coco.quotes.mint.refresh(ref());
    h.mint.restoreBehavior = 'all';
    await enable();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('finalized');
    expect((await h.coco.ops.mint.listByQuote(ref())).map((op) => op.amount.toNumber())).toEqual([
      10, 4,
    ]);
    expect(submissions()).toHaveLength(2);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(14);
  });

  it('keeps partial proof evidence from authorizing a replay after empty Restore', async () => {
    const remote = await fund();
    const pending = await prepare(10);
    h.mint.droppedMintResponses = 1;
    h.mint.restoreBehavior = 'partial';
    await expect(h.coco.ops.mint.execute(pending.id)).rejects.toThrow();
    remote.amountPaid += 10;
    await h.coco.quotes.mint.refresh(ref());
    await h.coco.ops.mint.recovery.run();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('executing');
    await h.coco.wallet.restore(h.mint.mintUrl);
    h.mint.restoreBehavior = 'none';
    await h.coco.ops.mint.recovery.run();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('executing');
    expect(submissions()).toHaveLength(1);
    h.mint.restoreBehavior = 'all';
    await h.coco.ops.mint.recovery.run();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('finalized');
    expect(submissions()).toHaveLength(1);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(10);
    await expectRecheck(10);
  });

  it('revisits every recovered batch member when the mint already issued the first request', async () => {
    const a = await fund();
    const b = await fund('b');
    h.mint.batchBehaviors.push('issue-then-drop');
    const original = await batch();
    expect(original.state).toBe('executing');
    for (const remote of [a, b]) {
      remote.amountPaid += 4;
      await h.coco.quotes.mint.refresh(ref(remote.quote));
    }
    await enable(true);
    // A replay rejected as underfunded cannot establish whether the request succeeded.
    expect((await h.coco.ops.mint.batch.get(original.id))?.state).toBe('executing');
    for (const { quoteId } of original.members) {
      await expect(
        h.coco.ops.mint.prepare({ quote: ref(quoteId), amount: 4 }),
      ).rejects.toMatchObject({
        reason: 'quote_busy',
      });
    }
    const { quotes, quote_amounts, outputs } = h.mint.batchRequests[0]!;
    expect(h.mint.batchRequests[1]).toMatchObject({ quotes, quote_amounts, outputs });
    h.mint.batchBehaviors.push({ code: 11003 });
    await h.coco.ops.mint.batch.recovery.run();
    await h.coco.waitForMintOperationProcessor();
    expect((await h.coco.ops.mint.batch.get(original.id))?.state).toBe('finalized');
    expect(h.mint.batchRequests[2]).toMatchObject({ quotes, quote_amounts, outputs });
    expect(h.mint.batchRequests[3]?.quote_amounts).toEqual([4, 4]);
    expect(h.mint.batchRequests).toHaveLength(4);
    expect(submissions()).toHaveLength(0);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(28);
  });
});
