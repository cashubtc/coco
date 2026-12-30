import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { MintQuoteKeyError, UnitMismatchError } from '../../models/Error.ts';
import {
  createBatchMintHarness,
  foreignKey,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';

describe.each(['bolt12', 'onchain'] as const)('Reusable %s quotes', (method) => {
  let h: BatchMintHarness;

  beforeEach(async () => {
    h = await createBatchMintHarness();
  });

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });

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

  it('can prepare a draw with the key allocated when creating the quote', async () => {
    const quote = await h.coco.quotes.mint.create({ mintUrl: h.mint.mintUrl, method, unit: 'sat' });

    h.mint.quotes.get(quote.quoteId)!.amountPaid = 5;
    await h.coco.quotes.mint.refresh(quote);
    const pending = await h.coco.ops.mint.prepare({ quote, amount: 5 });

    expect(pending.pubkey).toBe(quote.pubkey);
    expect(pending.pubkey).toBeDefined();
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

  it('records the remote accounting while a draw is still waiting for funds', async () => {
    const { remote, ref, pending } = await prepareDraw();
    remote.amountPaid = 7;
    remote.amountIssued = 4;

    const result = await h.coco.ops.mint.checkPayment(pending.id);

    expect(result.category).toBe('waiting');
    expect(result.observedRemoteStateAt).toEqual(expect.any(Number));
    expect(result.quoteSnapshot?.quote).toBe(ref.quoteId);
    const stored = await h.coco.quotes.mint.get(ref);
    expect(stored?.amountPaid.toNumber()).toBe(7);
    expect(stored?.amountIssued.toNumber()).toBe(4);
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
