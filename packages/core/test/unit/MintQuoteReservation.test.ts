import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';

describe.each(['bolt12', 'onchain'] as const)('One reservation per %s quote', (method) => {
  let h: BatchMintHarness;
  beforeEach(async () => {
    h = await createBatchMintHarness();
  });
  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });
  const ref = (quoteId = 'a') => ({ mintUrl: h.mint.mintUrl, method, quoteId });
  const fund = (quote = 'a', amountPaid = 10, amountIssued = 0) =>
    h.quote({ quote, method, amountPaid, amountIssued, pubkey: ownedKey.publicKeyHex });
  const prepare = (amount: number) => h.coco.ops.mint.prepare({ quote: ref(), amount });
  const batch = (amount?: number) =>
    h.coco.ops.mint.batch.execute({
      mintUrl: h.mint.mintUrl,
      method,
      members: [{ quoteId: 'b' }, { quoteId: 'a', amount }],
    });
  const owner = () => h.repo.mintQuoteRepository.getMintQuoteReservation(ref());
  const submissions = () => h.mint.requests.filter((r) => r.path === `/v1/mint/${method}`);
  const counter = async () =>
    (await h.repo.counterRepository.getCounter(h.mint.mintUrl, h.mint.keysetId()))?.counter;
  const enable = async (batchMintQuotes = false, autoClaimMintQuotes = true) => {
    await h.dispose();
    h = await createBatchMintHarness({
      repo: h.repo,
      mint: h.mint,
      processors: {
        mintOperationProcessor: { processIntervalMs: 5, batchMintQuotes, autoClaimMintQuotes },
      },
    });
    await h.coco.waitForMintOperationProcessor();
  };

  it('rejects a later busy member without allocating or reserving any other member', async () => {
    const remote = await fund();
    await fund('b');
    const pending = await prepare(6);
    const before = await counter();
    remote.amountPaid += 2;
    const updated = await h.coco.quotes.mint.refresh(ref());
    expect('usedByOperationId' in updated).toBe(false);
    expect(await owner()).toBe(pending.id);
    await expect(batch(4)).rejects.toMatchObject({ reason: 'standalone_operation', quoteId: 'a' });
    expect(await h.repo.mintQuoteRepository.getMintQuoteReservation(ref('b'))).toBeNull();
    expect(await counter()).toBe(before);
    expect(h.eventNames()).toEqual(['mint-op:pending']);
    expect(h.mint.batchRequests).toEqual([]);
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
    for (const { quoteId } of operation.members)
      expect(await h.repo.mintQuoteRepository.getMintQuoteReservation(ref(quoteId))).toBeNull();
    expect((await prepare(10)).state).toBe('pending');
  });

  it('rolls back proofs, finalization and the first release if the last batch owner differs', async () => {
    await fund();
    await fund('b');
    const quotes = h.repo.mintQuoteRepository;
    h.mint.onBatchIssued = async () => {
      h.mint.onBatchIssued = undefined;
      // Model an invalid late result by replacing the last member's owner at the storage boundary.
      const id = (await owner())!;
      await quotes.releaseMintQuote(ref(), id);
      await quotes.reserveMintQuote(ref(), 'other');
    };
    await expect(batch()).rejects.toThrow('not reserved');
    const [operation] = await h.coco.ops.mint.batch.listInFlight();
    expect(operation?.state).toBe('executing');
    expect(await quotes.getMintQuoteReservation(ref('b'))).toBe(operation!.id);
    expect(await owner()).toBe('other');
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(0);
    expect(h.eventNames()).toEqual(['batch-mint-op:executing']);
    await h.coco.ops.mint.batch.recovery.run();
    expect(h.mint.batchRequests).toHaveLength(1);
    await quotes.releaseMintQuote(ref(), 'other');
    await quotes.reserveMintQuote(ref(), operation!.id);
    h.mint.batchBehaviors.push({ code: 11003 });
    await h.coco.ops.mint.batch.recovery.run();
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(20);
    expect(await owner()).toBeNull();
    expect(await quotes.getMintQuoteReservation(ref('b'))).toBeNull();
  });

  it('keeps the original plan pending when another wallet has consumed part of the balance', async () => {
    const remote = await fund();
    const pending = await prepare(8);
    remote.amountIssued = 4;
    expect((await h.coco.ops.mint.execute(pending.id)).state).toBe('pending');
    expect(await owner()).toBe(pending.id);
    expect(submissions()).toHaveLength(0);
    expect((await h.coco.quotes.mint.get(ref()))?.amountIssued.toNumber()).toBe(4);
    remote.amountPaid += 2;
    expect((await h.coco.ops.mint.execute(pending.id)).state).toBe('finalized');
    expect(submissions()).toHaveLength(1);
    expect(await owner()).toBeNull();
  });

  it('rejects a changed payment request before dispatch or admission of a remainder', async () => {
    const remote = await fund();
    const pending = await prepare(6);
    const request = remote.request;
    remote.request = 'different-request';
    await expect(h.coco.ops.mint.execute(pending.id)).rejects.toThrow('changed identity');
    expect(await owner()).toBe(pending.id);
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('pending');
    expect(submissions()).toHaveLength(0);

    remote.request = request;
    expect((await h.coco.ops.mint.execute(pending.id)).state).toBe('finalized');
    const before = await counter();
    remote.request = 'different-request';
    await expect(prepare(4)).rejects.toThrow('changed identity');
    expect((await h.coco.quotes.mint.get(ref()))?.request).toBe(request);
    expect(await owner()).toBeNull();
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
    h.mint.quoteCheckBehavior = 'unavailable';
    await expect(prepare(20)).rejects.toThrow();
    h.mint.quoteCheckBehavior = 'ok';
    remote.amountIssued = 19;
    await expect(prepare(20)).rejects.toThrow('stale or conflicting');
    remote.amountIssued = 50;
    await fund('b');
    await expect(batch(20)).rejects.toMatchObject({ reason: 'unclaimable' });
    const count = h.mint.requests.length;
    await expect(prepare(20)).rejects.toMatchObject({ reason: 'insufficient_balance' });
    expect(h.mint.requests).toHaveLength(count);
    expect(await counter()).toBe(before);
    expect(await owner()).toBeNull();
    expect((await h.coco.ops.mint.listByQuote(ref())).map((op) => op.id)).toEqual([first.id]);
  });

  it('rejects a remainder checked before a competing settlement', async () => {
    await fund('a', 30);
    await h.coco.ops.mint.execute(await prepare(10));
    // The outstanding poll returns the same counters that the winner observed before settling.
    // The locally finalized amount changes even though the canonical observation does not.
    h.mint.onQuoteChecked = async () => {
      h.mint.onQuoteChecked = undefined;
      await h.coco.ops.mint.execute(await prepare(10));
    };
    await expect(prepare(10)).rejects.toMatchObject({ reason: 'insufficient_balance' });
    expect(submissions()).toHaveLength(2);
    expect(await owner()).toBeNull();
    expect((await prepare(10)).state).toBe('pending');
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
      expect(await owner()).toBe(pending.id);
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
      expect(await owner()).not.toBeNull();
    };
    remote.amountPaid = 10;
    await h.coco.quotes.mint.refresh(ref());
    await h.coco.waitForMintOperationProcessor();
    expect(submissions()).toHaveLength(2);
    expect(remote.amountIssued).toBe(14);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(14);
    expect(await owner()).toBeNull();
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
    expect(await owner()).toBeNull();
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
    expect(await owner()).toBe(pending.id);
    remote.amountPaid += 4;
    await h.coco.quotes.mint.refresh(ref());
    h.mint.restoreBehavior = 'all';
    await enable(false, false);
    expect(await owner()).toBeNull();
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

  it('recovers a legacy batch before an overlapping pending draw and preserves both output plans', async () => {
    await fund();
    await fund('b');
    const pending = await prepare(4);
    // Construct the pre-upgrade rows with two real plans sharing one counter sequence.
    // The old database had no reservation column and allowed both operations at once.
    await h.repo.mintQuoteRepository.releaseMintQuote(ref(), pending.id);
    await h.repo.mintOperationRepository.delete(pending.id);
    h.mint.batchBehaviors.push('network');
    const original = await batch(6);
    await h.repo.mintOperationRepository.create(pending);
    for (const member of original.members)
      await h.repo.mintQuoteRepository.releaseMintQuote(ref(member.quoteId), original.id);
    const before = await counter();
    await expect(prepare(1)).rejects.toMatchObject({ reason: 'quote_busy' });
    await expect(h.coco.ops.mint.prepare({ quote: ref('b'), amount: 1 })).rejects.toMatchObject({
      reason: 'quote_busy',
    });
    await h.coco.ops.mint.recovery.run();
    expect(submissions()).toHaveLength(0);
    h.mint.batchBehaviors.push('network');
    await h.coco.ops.mint.batch.recovery.run();
    for (const member of original.members)
      expect(await h.repo.mintQuoteRepository.getMintQuoteReservation(ref(member.quoteId))).toBe(
        original.id,
      );
    await enable();
    expect((await h.coco.ops.mint.batch.get(original.id))?.state).toBe('finalized');
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('finalized');
    expect(h.mint.batchRequests).toHaveLength(3);
    const { quotes, quote_amounts, outputs } = h.mint.batchRequests[0]!;
    for (const replay of h.mint.batchRequests.slice(1))
      expect(replay).toMatchObject({ quotes, quote_amounts, outputs });
    expect(submissions()).toHaveLength(1);
    expect((submissions()[0]!.body as { outputs: unknown[] }).outputs).toMatchObject(
      pending.outputData.keep.map((output) => ({ B_: output.blindedMessage.B_ })),
    );
    expect(await counter()).toBe(before);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(20);
  });

  it('keeps partial proof evidence from authorizing a legacy replay after empty Restore', async () => {
    const remote = await fund();
    const pending = await prepare(10);
    h.mint.droppedMintResponses = 1;
    h.mint.restoreBehavior = 'partial';
    await expect(h.coco.ops.mint.execute(pending.id)).rejects.toThrow();
    // Model a v2 recovery returning this submitted request to pending.
    await h.repo.mintOperationRepository.update(pending);
    await h.repo.mintQuoteRepository.releaseMintQuote(ref(), pending.id);
    remote.amountPaid += 10;
    await h.coco.quotes.mint.refresh(ref());
    await h.coco.ops.mint.recovery.run();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('pending');
    await h.coco.wallet.restore(h.mint.mintUrl);
    h.mint.restoreBehavior = 'none';
    await h.coco.ops.mint.recovery.run();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('pending');
    expect(submissions()).toHaveLength(1);
    h.mint.restoreBehavior = 'all';
    await h.coco.ops.mint.recovery.run();
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('finalized');
    expect(submissions()).toHaveLength(1);
    expect((await h.coco.wallet.balances.total()).spendable.toNumber()).toBe(10);
  });

  it('revisits every recovered batch member when the mint already issued the first request', async () => {
    const a = await fund();
    const b = await fund('b');
    h.mint.batchBehaviors.push('issue-then-drop');
    const original = await batch();
    expect(await owner()).toBe(original.id);
    for (const remote of [a, b]) {
      remote.amountPaid += 4;
      await h.coco.quotes.mint.refresh(ref(remote.quote));
    }
    await enable(true);
    // A replay rejected as underfunded cannot establish whether the request succeeded.
    expect((await h.coco.ops.mint.batch.get(original.id))?.state).toBe('executing');
    expect(await owner()).toBe(original.id);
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
