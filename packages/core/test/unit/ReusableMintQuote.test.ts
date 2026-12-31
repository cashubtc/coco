import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { MintQuoteKeyError, UnitMismatchError } from '../../models/Error.ts';
import type { MintQuote } from '../../models/MintQuote.ts';
import {
  createBatchMintHarness,
  foreignKey,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import { ControlledSocket } from '../fixtures/ControlledSocket.ts';

describe.each(['bolt12', 'onchain'] as const)('Reusable %s quotes', (method) => {
  let h: BatchMintHarness;

  beforeEach(async () => {
    h = await createBatchMintHarness();
  });

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });

  async function restart(options: Parameters<typeof createBatchMintHarness>[0] = {}) {
    await h.dispose();
    h = await createBatchMintHarness({ mint: h.mint, repo: h.repo, ...options });
  }

  const prepare = (amount: number, quoteId = 'reusable', mintUrl = h.mint.mintUrl) =>
    h.coco.ops.mint.prepare({ quote: { mintUrl, method, quoteId }, amount });

  function trackUpdates() {
    const updates: MintQuote[] = [];
    h.coco.on('mint-quote:updated', ({ quote }) => {
      updates.push(quote);
    });
    return updates;
  }

  async function seedQuote(pubkey = ownedKey.publicKeyHex) {
    const remote = await h.quote({ method, quote: 'reusable', amountPaid: 0, pubkey });
    const ref = { mintUrl: h.mint.mintUrl, method, quoteId: remote.quote };
    return { remote, ref };
  }

  async function prepareDraw() {
    const { remote, ref } = await seedQuote();
    remote.amountPaid = 5;
    await h.coco.quotes.mint.refresh(ref);
    const pending = await h.coco.ops.mint.prepare({ quote: ref, amount: 5 });
    return { remote, ref, pending };
  }

  it('uses the creation response for 30 seconds and retains the quote key', async () => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    const quote = await h.coco.quotes.mint.create({ mintUrl: h.mint.mintUrl, method, unit: 'sat' });

    h.mint.quotes.get(quote.quoteId)!.amountPaid = 5;
    clock.mockReturnValue(29_999);
    await expect(prepare(5, quote.quoteId)).rejects.toMatchObject({
      reason: 'insufficient_balance',
    });
    clock.mockReturnValue(30_000);
    const pending = await h.coco.ops.mint.prepare({ quote, amount: 5 });

    expect(pending.pubkey).toBe(quote.pubkey);
    expect(pending.pubkey).toBeDefined();
  });

  it.each([
    [null, null],
    [20, 20],
    [20, 21],
  ] as const)('renews silently when updated_at goes from %j to %j', async (initial, next) => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    const { remote, ref } = await seedQuote();
    remote.amountPaid = 5;
    h.mint.checkQuoteResponse = (q) => Response.json({ ...q, updated_at: initial });
    const checked = await h.coco.quotes.mint.refresh(ref);
    const updates = trackUpdates();

    clock.mockReturnValue(20_000);
    h.mint.checkQuoteResponse = (q) => Response.json({ ...q, updated_at: next });
    const renewed = await h.coco.quotes.mint.refresh({ ...ref, mintUrl: ref.mintUrl + '/' });
    expect(renewed.remoteUpdatedAt).toBe(next);
    if (initial === next) expect(renewed).toEqual(checked);
    clock.mockReturnValue(40_000);
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(6)).rejects.toMatchObject({ reason: 'insufficient_balance' });
    expect(await h.coco.quotes.mint.get(ref)).toEqual(renewed);
    expect(updates).toHaveLength(0);
    await restart();
    await expect(prepare(5)).rejects.toMatchObject({ status: 503 });
  });

  it('keeps the previous verification and publishes nothing if the quote commit fails', async () => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    const { remote, ref } = await seedQuote();
    remote.amountPaid = 5;
    const checked = await h.coco.quotes.mint.refresh(ref);
    const updates = trackUpdates();
    const transaction = h.repo.withTransaction.bind(h.repo);
    h.repo.withTransaction = (work) =>
      transaction(async (tx) => {
        const result = await work(tx);
        const staged = await tx.mintQuoteRepository.getMintQuoteById(ref);
        if (staged?.amountPaid.equals(7)) throw new Error('Quote commit failed');
        return result;
      });

    remote.amountPaid = 7;
    await expect(h.coco.quotes.mint.refresh(ref)).rejects.toThrow('Quote commit failed');
    h.repo.withTransaction = transaction;
    expect(await h.coco.quotes.mint.get(ref)).toEqual(checked);
    expect(updates).toHaveLength(0);
    h.mint.quoteCheckBehavior = 'unavailable';
    expect((await prepare(5)).state).toBe('pending');
  });

  it('keeps verification specific to the mint and the stored balance', async () => {
    const { remote, ref } = await seedQuote();
    remote.amountPaid = 5;
    const checked = await h.coco.quotes.mint.refresh(ref);
    const mintUrl = 'https://other-mint.test';
    await h.coco.mint.addMint(mintUrl, { trusted: true });
    await h.repo.mintQuoteRepository.upsertMintQuote({ ...checked, mintUrl });
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(5, ref.quoteId, mintUrl)).rejects.toMatchObject({ status: 503 });
    await expect(prepare(6)).rejects.toMatchObject({ reason: 'insufficient_balance' });
    remote.amountPaid++;
    await h.persist(ref.quoteId);
    await expect(prepare(6)).rejects.toMatchObject({ status: 503 });
  });

  it('does not renew on stale, conflicting, impossible or mismatched replies', async () => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    const { remote, ref } = await seedQuote();
    const updates = trackUpdates();
    remote.amountPaid = 5;
    const refresh = (fields: object) => {
      h.mint.checkQuoteResponse = (q) => Response.json({ ...q, ...fields });
      return h.coco.quotes.mint.refresh(ref);
    };
    // The older request finishes 20s after an identical, newer response.
    h.mint.onQuoteChecked = async () => {
      h.mint.onQuoteChecked = undefined;
      await h.coco.quotes.mint.refresh(ref);
      clock.mockReturnValue(20_000);
    };
    const valid = await refresh({ updated_at: 20 });
    for (const fields of [
      { updated_at: 19 },
      { updated_at: 20, amount_issued: 4 },
      { updated_at: 21, amount_paid: 3 },
      { updated_at: 21, amount_issued: 6 },
    ])
      expect(await refresh(fields)).toEqual(valid);
    await expect(refresh({ quote: 'other' })).rejects.toThrow();
    await expect(refresh({ request: 'different' })).rejects.toThrow();
    h.mint.createQuoteResponse = (q) => Response.json({ ...q, quote: ref.quoteId, amount_paid: 5 });
    await expect(h.coco.quotes.mint.create({ mintUrl: ref.mintUrl, method })).rejects.toThrow();
    expect(await h.coco.quotes.mint.get(ref)).toEqual(valid);
    expect(updates).toEqual([valid]);
    clock.mockReturnValue(30_000);
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(5)).rejects.toMatchObject({ status: 503 });
  });

  const nextUpdate = () =>
    new Promise<string>((resolve) => h.coco.once('mint-quote:updated', (q) => resolve(q.quoteId)));

  async function watch() {
    const socket = new ControlledSocket();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.mint.onQuoteChecked = () => {
      h.mint.onQuoteChecked = undefined;
      started.resolve();
      return release.promise;
    };
    await restart({
      watchers: { mintOperationWatcher: {} },
      webSocketFactory: () => socket,
      subscriptions: { fastPollingIntervalMs: 60_000, slowPollingIntervalMs: 60_000 },
    });
    await started.promise;
    socket.emit('open');
    return { socket, respond: release.resolve };
  }

  it('accepts WebSocket payments only after an HTTP check since the last issuance', async () => {
    using clock = spyOn(performance, 'now').mockReturnValue(0);
    const { remote, ref } = await seedQuote();
    const { socket, respond } = await watch();
    const subId = socket.requests[0]!.params.subId;
    const notify = async (changes: object) => {
      const updated = nextUpdate();
      const payload = { ...h.mint.quoteResponse(ref.quoteId), ...changes };
      socket.emit('message', {
        data: JSON.stringify({ jsonrpc: '2.0', method: 'subscribe', params: { subId, payload } }),
      });
      expect(await updated).toBe(ref.quoteId);
    };
    try {
      remote.amountPaid = 10;
      await notify({ updated_at: 20 });
      h.mint.quoteCheckBehavior = 'unavailable';
      await expect(prepare(4)).rejects.toMatchObject({ status: 503 });
      h.mint.quoteCheckBehavior = 'ok';
      await h.coco.quotes.mint.refresh(ref);
      clock.mockReturnValue(29_999);
      await notify({ updated_at: 21, expiry: remote.expiry + 60 });
      clock.mockReturnValue(30_000);
      h.mint.quoteCheckBehavior = 'unavailable';
      await expect(prepare(4)).rejects.toMatchObject({ status: 503 });

      remote.amountPaid = 12;
      await notify({ updated_at: 22 });
      const pending = await prepare(4);
      h.mint.quoteCheckBehavior = 'ok';
      expect((await h.coco.ops.mint.execute(pending)).state).toBe('finalized');
      await notify({ updated_at: 23, amount_paid: 13, amount_issued: 0 });
      h.mint.quoteCheckBehavior = 'unavailable';
      await expect(prepare(9)).rejects.toMatchObject({ status: 503 });
    } finally {
      respond();
    }
  });

  it.each(['single', 'batch'])('reuses %s polls only for unsettled quotes', async (mode) => {
    if (mode === 'single') await restart({ repo: undefined, nut29: null });
    else
      for (const quote of ['a', 'b'])
        await h.quote({ quote, method, amountPaid: 10, pubkey: ownedKey.publicKeyHex });
    const { remote, ref } = await seedQuote();
    remote.amountPaid = 5;
    const { respond } = await watch();
    if (mode === 'batch') await h.coco.ops.mint.execute(await prepare(4, 'a'));
    const applied = nextUpdate();
    respond();
    expect(await applied).toBe(ref.quoteId);
    h.mint.quoteCheckBehavior = 'unavailable';
    expect((await prepare(5)).state).toBe('pending');
    if (mode === 'batch') {
      expect((await prepare(10, 'b')).state).toBe('pending');
      await expect(prepare(6, 'a')).rejects.toMatchObject({ status: 503 });
    }
  });

  it('checks the stored pubkey before the unit on refresh', async () => {
    const { remote, ref } = await seedQuote();
    remote.pubkey = foreignKey.publicKeyHex;
    remote.unit = 'usd';

    await expect(h.coco.quotes.mint.refresh(ref)).rejects.toThrow('instead of requested pubkey');
  });

  it('rejects a different unit on refresh', async () => {
    const { remote, ref } = await seedQuote();
    remote.unit = 'usd';

    await expect(h.coco.quotes.mint.refresh(ref)).rejects.toThrow(UnitMismatchError);
  });

  if (method === 'bolt12') {
    it.each([
      ['changed', 11],
      ['missing', undefined],
    ] as const)('rejects a %s fixed offer amount on refresh', async (_, amount) => {
      const quote = await h.coco.quotes.mint.create({
        mintUrl: h.mint.mintUrl,
        method,
        amount: 10,
      });
      const remote = h.mint.quotes.get(quote.quoteId)!;
      remote.amount = amount;
      remote.amountPaid = 10;

      await expect(h.coco.quotes.mint.refresh(quote)).rejects.toThrow(
        'does not match requested amount 10',
      );
      expect((await h.coco.quotes.mint.get(quote))?.amountPaid.toNumber()).toBe(0);
    });
  }

  it('requires the NUT-20 quote key before preparing a draw', async () => {
    const { ref } = await seedQuote(foreignKey.publicKeyHex);

    await expect(h.coco.ops.mint.prepare({ quote: ref, amount: 5 })).rejects.toThrow(
      new MintQuoteKeyError(`Missing NUT-20 mint quote key for pubkey ${foreignKey.publicKeyHex}`),
    );
    expect(await h.coco.ops.mint.listByQuote(ref)).toEqual([]);
  });

  it('checks a pending draw against the stored accounting and publishes each change once', async () => {
    const { remote, ref, pending } = await prepareDraw();
    const updates = trackUpdates();
    const check = (updated_at: number) => {
      h.mint.checkQuoteResponse = (q) => Response.json({ ...q, updated_at });
      return h.coco.ops.mint.checkPayment(pending.id);
    };
    remote.amountPaid = 7;
    remote.amountIssued = 4;

    const result = await check(20);

    expect(result.category).toBe('waiting');
    expect(result.observedRemoteStateAt).toEqual(expect.any(Number));
    expect(result.quoteSnapshot?.quote).toBe(ref.quoteId);
    const stored = (await h.coco.quotes.mint.get(ref))!;
    expect(stored.amountPaid.toNumber()).toBe(7);
    expect(stored.amountIssued.toNumber()).toBe(4);
    expect(stored.remoteUpdatedAt).toBe(20);
    expect(updates).toEqual([stored]);

    await check(20);
    expect(await h.coco.quotes.mint.get(ref)).toEqual(stored);
    await check(21);
    const newer = await h.coco.quotes.mint.get(ref);
    expect(newer?.remoteUpdatedAt).toBe(21);

    // Both replies would fund the draw if their conflicting or stale counters were used.
    remote.amountPaid = 10;
    expect((await check(21)).category).toBe('waiting');
    expect((await check(20)).category).toBe('waiting');
    expect(await h.coco.quotes.mint.get(ref)).toEqual(newer);
    expect(updates).toEqual([stored]);
  });

  it.each([
    ['request', 'unrelated', 'conflicts with pending operation identity'],
    ['unit', 'usd', 'Unit mismatch'],
    ['pubkey', foreignKey.publicKeyHex, 'instead of requested pubkey'],
  ] as const)('discards a pending response with a different %s', async (field, value, reason) => {
    const { remote, ref, pending } = await prepareDraw();
    remote.amountPaid = 7;
    remote[field] = value;

    const result = await h.coco.ops.mint.checkPayment(pending.id);

    expect(result.category).toBe('terminal');
    expect(result.quoteSnapshot).toBeUndefined();
    expect(result.terminalFailure).toMatchObject({
      code: 'invalid_quote',
      retryable: false,
      observedAt: result.observedRemoteStateAt,
    });
    expect(result.terminalFailure?.reason).toContain(reason);
    expect((await h.coco.quotes.mint.get(ref))?.amountPaid.toNumber()).toBe(5);
  });

  it('discards an unrelated response even when the operation lacks a pubkey', async () => {
    const { remote, ref, pending } = await prepareDraw();
    await h.repo.mintOperationRepository.update({ ...pending, pubkey: undefined });
    remote.amountPaid = 7;
    remote.request = 'unrelated';

    const result = await h.coco.ops.mint.checkPayment(pending.id);

    expect(result.terminalFailure?.code).toBe('invalid_quote');
    expect(result.quoteSnapshot).toBeUndefined();
    expect((await h.coco.quotes.mint.get(ref))?.amountPaid.toNumber()).toBe(5);
  });

  it('records a matching response before failing an operation without a pubkey', async () => {
    const { remote, ref, pending } = await prepareDraw();
    await h.repo.mintOperationRepository.update({ ...pending, pubkey: undefined });
    remote.amountPaid = 7;

    const result = await h.coco.ops.mint.checkPayment(pending.id);

    expect(result.category).toBe('terminal');
    expect(result.quoteSnapshot?.quote).toBe(ref.quoteId);
    expect(result.terminalFailure).toMatchObject({
      code: 'missing_quote_pubkey',
      retryable: false,
      observedAt: result.observedRemoteStateAt,
    });
    expect((await h.coco.quotes.mint.get(ref))?.amountPaid.toNumber()).toBe(7);
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('failed');
  });
});
