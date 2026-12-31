import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';

describe.each(['bolt12', 'onchain'] as const)('Reusable %s issuance', (method) => {
  let h: BatchMintHarness;

  beforeEach(async () => {
    h = await createBatchMintHarness();
  });

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });

  async function prepareDraw() {
    const { mint, coco } = h;
    const quote = await h.quote({
      method,
      quote: 'reusable',
      amountPaid: 12,
      pubkey: ownedKey.publicKeyHex,
    });
    const pending = await coco.ops.mint.prepare({
      quote: { mintUrl: mint.mintUrl, method, quoteId: quote.quote },
      amount: 5,
    });
    return { quote, pending };
  }

  it('keeps the operation recoverable when Restore fails after an initial duplicate', async () => {
    const { pending } = await prepareDraw();
    h.mint.mintRejections.push({ code: 20002, detail: 'duplicate' });
    h.mint.restoreBehavior = 'unavailable';

    // BOLT12 surfaces the Restore failure. On-chain preserves the original mint rejection.
    await expect(h.coco.ops.mint.execute(pending.id)).rejects.toMatchObject(
      method === 'bolt12' ? { status: 503 } : { code: 20002 },
    );
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('executing');
  });

  it('restores a lost response after a duplicate replay without drawing twice', async () => {
    const { mint, coco } = h;
    const { quote, pending } = await prepareDraw();
    // The first Restore misses the signatures and the quote can still fund another draw.
    mint.droppedMintResponses = 1;
    let restores = 0;
    mint.restoreResponse = (response) =>
      ++restores === 1 ? { outputs: [], signatures: [] } : response;

    const result = await coco.ops.mint.execute(pending.id);

    expect(result.state).toBe('finalized');
    expect(quote.amountIssued).toBe(5);
    expect((await coco.wallet.balances.total()).spendable.toNumber()).toBe(5);
    const submissions = mint.requests.filter(({ path }) => path === `/v1/mint/${method}`);
    const outputs = pending.outputData.keep.map(({ blindedMessage }) => ({
      ...blindedMessage,
      amount: Number(blindedMessage.amount),
    }));
    expect(submissions.map(({ body }) => body)).toMatchObject([{ outputs }, { outputs }]);
  });
});
