import { afterEach, describe, expect, it } from 'bun:test';
import { createBatchMintHarness, type BatchMintHarness } from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';

const mintUrl = 'https://batch-mint.test';

/**
 * Storage adapters return an empty unit for a keyset row stored without one. Coco reads such a row
 * in the default unit everywhere it uses a stored keyset, not only during proof selection.
 */
describe('Stored keyset without a unit', () => {
  const harnesses: BatchMintHarness[] = [];
  let mint: FakeBatchMint | undefined;

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.dispose();
    mint?.uninstall();
    mint = undefined;
  });

  const setup = async () => {
    if (!mint) {
      mint = new FakeBatchMint();
      mint.install();
    }
    // A distinct seed per Wallet, so a receiver's outputs never repeat a sender's spent secrets.
    const harness = await createBatchMintHarness({
      mint,
      seed: new Uint8Array(64).fill(harnesses.length + 1),
    });
    harnesses.push(harness);
    return harness;
  };
  /** Rewrites every stored keyset row of the mint as an older release could have left it. */
  const blankStoredUnits = async (h: BatchMintHarness, unit = '') => {
    for (const keyset of await h.repo.keysetRepository.getKeysetsByMintUrl(mintUrl)) {
      await h.repo.keysetRepository.updateKeyset({ ...keyset, unit });
    }
  };
  const fund = async (h: BatchMintHarness, quoteId: string, amount: number) => {
    await h.quote({ quote: quoteId, method: 'bolt11', amount, amountPaid: amount });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId },
      amount,
    });
    return h.coco.ops.mint.execute(operation.id);
  };
  const readyAmounts = async (h: BatchMintHarness) =>
    (await h.repo.proofRepository.getAvailableProofs(mintUrl, { unit: 'sat' }))
      .map((proof) => proof.amount.toNumber())
      .sort((a, b) => a - b);

  it.each([
    ['blank', ''],
    ['whitespace-only', '   '],
  ])('mints on an active keyset whose stored unit is %s', async (_name, storedUnit) => {
    const h = await setup();
    await blankStoredUnits(h, storedUnit);

    expect((await fund(h, 'q', 8)).state).toBe('finalized');
    expect(await readyAmounts(h)).toEqual([8]);
  });

  it('sends with a swap and receives on keysets stored without a unit', async () => {
    const sender = await setup();
    expect((await fund(sender, 'fund', 8)).state).toBe('finalized');
    await blankStoredUnits(sender);
    const prepared = await sender.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect(prepared.needsSwap).toBe(true);
    const { token } = await sender.coco.ops.send.execute(prepared.id);
    expect(await readyAmounts(sender)).toEqual([1, 4]);

    const receiver = await setup();
    await blankStoredUnits(receiver);
    const receive = await receiver.coco.ops.receive.prepare({ token });

    expect((await receiver.coco.ops.receive.execute(receive.id)).state).toBe('finalized');
    expect(await readyAmounts(receiver)).toEqual([1, 2]);
  });

  it('recovers a Send and a Receive from Restore on keysets stored without a unit', async () => {
    const sender = await setup();
    expect((await fund(sender, 'fund', 8)).state).toBe('finalized');
    await blankStoredUnits(sender);
    const prepared = await sender.coco.ops.send.prepare({ mintUrl, amount: 3 });
    sender.mint.droppedSwapResponses = 1;
    await sender.coco.ops.send.execute(prepared.id).catch(() => undefined);
    expect((await sender.coco.ops.send.get(prepared.id))?.state).toBe('executing');

    await sender.coco.ops.send.recovery.run();

    const pending = await sender.coco.ops.send.get(prepared.id);
    expect(pending?.state).toBe('pending');
    expect(await readyAmounts(sender)).toEqual([1, 4]);
    const token = pending && 'token' in pending ? pending.token : undefined;
    expect(token).toBeDefined();

    const receiver = await setup();
    await blankStoredUnits(receiver);
    const receive = await receiver.coco.ops.receive.prepare({ token: token! });
    receiver.mint.droppedSwapResponses = 1;
    const start = receiver.mint.requests.length;

    // Receive recovers a lost swap response itself, before execute() returns.
    expect((await receiver.coco.ops.receive.execute(receive.id)).state).toBe('finalized');

    expect(receiver.mint.requests.slice(start).map(({ path }) => path)).toContain('/v1/restore');
    expect(await readyAmounts(receiver)).toEqual([1, 2]);
  });
});
