import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Amount } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it } from 'bun:test';
import { MintOperationError } from '../../models/Error.ts';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote.ts';
import { createBatchMintHarness, type BatchMintHarness } from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';

/** NUT-00 12002: the mint no longer accepts outputs on this keyset. */
const keysetInactive = { code: 12002, detail: 'Keyset is inactive' };
/** BOLT11 test vector from the BOLT11 specification, for 2500u (250,000 sat). */
const invoice =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';

const mintUrl = 'https://batch-mint.test';
const v3KeysetId = `02${'00'.repeat(32)}`;

/**
 * Keyset rejections and cashu-ts rc.13 boundaries at the Manager surface: a real Manager over
 * Memory repositories and an in-process HTTP mint.
 */
describe('Keyset rejection', () => {
  const harnesses: BatchMintHarness[] = [];
  let installed: FakeBatchMint | undefined;

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.dispose();
    installed?.uninstall();
    installed = undefined;
  });

  /** A Manager over the shared fake mint, installed on first use. */
  const setup = async (options: { mint?: FakeBatchMint; nut20?: boolean } = {}) => {
    let mint = options.mint;
    if (!mint) {
      mint = new FakeBatchMint();
      if (options.nut20 !== undefined) mint.nut20 = options.nut20;
      mint.install();
      installed = mint;
    }
    const harness = await createBatchMintHarness({ mint });
    harnesses.push(harness);
    return harness;
  };
  const paths = (h: BatchMintHarness, start: number) =>
    h.mint.requests.slice(start).map(({ path }) => path);
  const readyAmounts = async (h: BatchMintHarness) =>
    (await h.repo.proofRepository.getAvailableProofs(mintUrl, { unit: 'sat' }))
      .map((proof) => proof.amount.toNumber())
      .sort((a, b) => a - b);
  const fund = async (h: BatchMintHarness, quoteId: string, amount: number) => {
    await h.quote({ quote: quoteId, method: 'bolt11', amount, amountPaid: amount });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId },
      amount,
    });
    expect((await h.coco.ops.mint.execute(operation.id)).state).toBe('finalized');
  };
  /** Melt quotes are not served by the fake mint, so the canonical quote is stored directly. */
  const storeMeltQuote = (h: BatchMintHarness, feeReserve = 0) =>
    h.repo.meltQuoteRepository.upsertMeltQuote(
      meltQuoteFromBolt11Response(mintUrl, {
        quote: 'melt',
        request: invoice,
        amount: Amount.from(3),
        fee_reserve: Amount.from(feeReserve),
        unit: 'sat',
        expiry: 9_999_999_999,
        state: 'UNPAID',
        payment_preimage: null,
      }),
    );
  const expectMintError = (error: unknown, code = keysetInactive.code) => {
    expect(error).toBeInstanceOf(MintOperationError);
    expect((error as MintOperationError).code).toBe(code);
  };
  const sendToken = async (amount = 8) => {
    const sender = await setup();
    await fund(sender, 'sender', amount);
    const { token } = await sender.coco.ops.send.execute(
      await sender.coco.ops.send.prepare({ mintUrl, amount }),
    );
    return { sender, receiver: await setup({ mint: sender.mint }), token };
  };

  it('fails a Send with the mint error and releases its inputs', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
    const prepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect(prepared.needsSwap).toBe(true);
    h.mint.swapRejections.push(keysetInactive);
    const start = h.mint.requests.length;

    const error = await h.coco.ops.send.execute(prepared.id).catch((caught: unknown) => caught);

    expectMintError(error);
    expect((await h.coco.ops.send.get(prepared.id))?.state).toBe('rolled_back');
    expect(await readyAmounts(h)).toEqual([8]);
    expect(paths(h, start)).toEqual(['/v1/swap']);
  });

  it('rolls back a Receive with the mint error', async () => {
    const { sender, receiver, token } = await sendToken();
    const prepared = await receiver.coco.ops.receive.prepare({ token });
    sender.mint.swapRejections.push(keysetInactive);
    const start = sender.mint.requests.length;

    const error = await receiver.coco.ops.receive
      .execute(prepared.id)
      .catch((caught: unknown) => caught);

    expectMintError(error);
    expect((await receiver.coco.ops.receive.get(prepared.id))?.state).toBe('rolled_back');
    expect(paths(sender, start)).toEqual(['/v1/swap']);
  });

  it('defers a Melt pre-swap rejection and ignores advertised v3 keysets', async () => {
    // The mint advertises a v3 keyset, newest and cheapest, alongside the existing one.
    const mint = new FakeBatchMint();
    mint.advertisedKeysets.push({ id: v3KeysetId, unit: 'sat', active: true, input_fee_ppk: 0 });
    mint.install();
    installed = mint;
    const h = await setup({ mint });
    await fund(h, 'fund', 8);
    await fund(h, 'follow-up', 8);
    await storeMeltQuote(h);
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    expect(prepared.needsSwap).toBe(true);
    h.mint.swapRejections.push(keysetInactive);
    const start = h.mint.requests.length;

    const error = await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught);

    expectMintError(error);
    const deferred = await h.coco.ops.melt.get(prepared.id);
    expect(deferred?.state).toBe('executing');
    expect(deferred && 'error' in deferred && deferred.error).toBe(keysetInactive.detail);
    expect(paths(h, start)).toEqual(['/v1/swap']);

    // A follow-up preparation still selects the non-v3 keyset and never fetches v3 keys.
    const next = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect(next.outputData?.send[0]?.blindedMessage.id).toBe(h.mint.keysetId('sat'));
    expect(h.mint.requests.map(({ path }) => path)).not.toContain(`/v1/keys/${v3KeysetId}`);
  });

  it('leaves a bolt11 Mint Operation executing and reports the mint error', async () => {
    const h = await setup();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 8,
    });
    // The submission and the replay that execute() attempts after it.
    h.mint.mintRejections.push(keysetInactive, keysetInactive);
    const start = h.mint.requests.length;

    const error = await h.coco.ops.mint.execute(operation.id).catch((caught: unknown) => caught);

    expectMintError(error);
    expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('executing');
    expect(paths(h, start)).toEqual([
      '/v1/mint/bolt11',
      '/v1/mint/quote/bolt11/q',
      '/v1/mint/bolt11',
    ]);
  });

  it('mints a bolt11 quote with exactly one request (no pre-mint quote check)', async () => {
    const h = await setup();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 8,
    });
    const start = h.mint.requests.length;

    expect((await h.coco.ops.mint.execute(operation.id)).state).toBe('finalized');
    expect(paths(h, start)).toEqual(['/v1/mint/bolt11']);
  });

  it('creates an unlocked bolt11 quote on a mint without NUT-20 and refuses a locked one', async () => {
    const h = await setup({ nut20: false });
    const start = h.mint.requests.length;

    const quote = await h.coco.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 10 });

    expect(quote.amount?.toNumber()).toBe(10);
    const created = h.mint.requests.slice(start);
    expect(created.map(({ path }) => path)).toEqual(['/v1/mint/quote/bolt11']);
    expect(created[0]!.body).toEqual({ amount: 10, unit: 'sat' });
    await expect(
      h.coco.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 10, locked: true }),
    ).rejects.toThrow('NUT-20');
    expect(h.mint.requests).toHaveLength(start + 1);
  });

  it('constructs runtime Wallet instances only through createStrictWallet (except Sweep)', () => {
    const coreRoot = join(import.meta.dir, '../..');
    const excludedDirs = new Set(['dist', 'node_modules', 'test', 'coverage']);
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!excludedDirs.has(entry.name)) walk(join(dir, entry.name));
        } else if (entry.name.endsWith('.ts')) {
          files.push(join(dir, entry.name));
        }
      }
    };
    walk(coreRoot);

    const directWalletSites = files
      .filter((file) => /\bnew\s+Wallet\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(coreRoot, file).replaceAll('\\', '/'))
      .sort();

    expect(directWalletSites).toEqual([
      'infra/StrictWallet.ts',
      'services/WalletRestoreService.ts',
    ]);
  });
});
