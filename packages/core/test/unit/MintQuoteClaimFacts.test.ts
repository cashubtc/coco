import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';

/**
 * Standalone Mint claimability counts Batch Mint Members: finalized members as local issuance and
 * executing members as Mint Quote Reservations. Failed batches count for nothing.
 */
describe('Mint Quote claim facts with Batch Mint Operations', () => {
  let h: BatchMintHarness;

  beforeEach(async () => {
    h = await createBatchMintHarness();
  });

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });

  const prepare = (method: 'bolt11' | 'onchain', quoteId: string, amount: number) =>
    h.coco.ops.mint.prepare({ quote: { mintUrl: h.mint.mintUrl, method, quoteId }, amount });

  it('rejects standalone preparation of a BOLT11 quote a finalized batch claimed', async () => {
    for (const quote of ['a', 'b'])
      await h.quote({ quote, method: 'bolt11', amount: 10, amountPaid: 10 });
    const batch = await h.coco.ops.mint.batch.execute({
      mintUrl: h.mint.mintUrl,
      method: 'bolt11',
      members: [{ quoteId: 'a' }, { quoteId: 'b' }],
    });

    await expect(prepare('bolt11', 'a', 10)).rejects.toThrow(
      `already tracked by operation ${batch.id}`,
    );
  });

  describe('reusable quotes', () => {
    /** A failed request releases its quote without increasing local issuance. */
    const arrange = async (paid: number) => {
      const onchain = (quote: string, amountPaid: number) =>
        h.quote({ quote, method: 'onchain', amountPaid, pubkey: ownedKey.publicKeyHex });
      await onchain('reusable', paid);
      const batchWith = async (other: string, amount: number) => {
        await onchain(other, 4);
        return h.coco.ops.mint.batch.execute({
          mintUrl: h.mint.mintUrl,
          method: 'onchain',
          members: [{ quoteId: 'reusable', amount }, { quoteId: other }],
        });
      };
      expect((await batchWith('finalized', 5)).state).toBe('finalized');
      h.mint.batchBehaviors.push({ code: 20008 });
      expect((await batchWith('failed', 7)).state).toBe('failed');
      return batchWith;
    };

    it('can claim the exact remaining balance after finalization and a definitive rejection', async () => {
      await arrange(30);
      await expect(prepare('onchain', 'reusable', 26)).rejects.toMatchObject({
        reason: 'insufficient_balance',
      });
      const operation = await prepare('onchain', 'reusable', 25);
      expect((await h.coco.ops.mint.execute(operation.id)).state).toBe('finalized');
    });

    it('blocks every new draw while a batch still owns the quote', async () => {
      const batchWith = await arrange(30);
      h.mint.batchBehaviors.push('network');
      const batch = await batchWith('executing', 10);
      await expect(prepare('onchain', 'reusable', 1)).rejects.toMatchObject({
        reason: 'quote_busy',
      });
      await h.coco.ops.mint.batch.recovery.run();
      expect((await h.coco.ops.mint.batch.get(batch.id))?.state).toBe('finalized');
      expect((await prepare('onchain', 'reusable', 15)).state).toBe('pending');
    });
  });
});
