import { Amount } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import type { CoreEvents } from '../../events/types.ts';
import { MintOperationError, OutputKeysetInactiveError } from '../../models/Error.ts';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote.ts';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';

/** NUT-00 12002: the mint no longer accepts outputs on this keyset. */
const keysetInactive = { code: 12002, detail: 'Keyset is inactive' };
/** BOLT11 test vector from the BOLT11 specification, for 2500u (250,000 sat). */
const invoice =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';

/** What the mint receives when Coco fetches its metadata: info, then its keysets. */
const metadataRefresh = ['/v1/info', '/v1/keysets'];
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
    setSystemTime();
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
    const harness = await createBatchMintHarness({
      mint,
      seedGetter: options.mint ? async () => new Uint8Array(64).fill(6) : undefined,
    });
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
  /** Record the named events this Manager publishes from now on. */
  const listen = (h: BatchMintHarness, names: readonly (keyof CoreEvents)[]) => {
    const seen: Array<keyof CoreEvents> = [];
    for (const name of names) h.coco.on(name, () => void seen.push(name));
    return seen;
  };
  /** Execution cancelled the operation for its saved output keyset instead of submitting it. */
  const expectCancelled = (
    error: unknown,
    operationType: OutputKeysetInactiveError['operationType'],
    operationId: string,
    keysetId: string,
  ) => {
    expect(error).toBeInstanceOf(OutputKeysetInactiveError);
    expect(error).toMatchObject({ operationType, operationId, mintUrl, keysetIds: [keysetId] });
  };
  const expectMintError = (error: unknown, code = keysetInactive.code) => {
    expect(error).toBeInstanceOf(MintOperationError);
    expect((error as MintOperationError).code).toBe(code);
  };
  /** Rotate the mint keyset and expire the 5-minute metadata and wallet caches. */
  const rotateKeyset = (h: BatchMintHarness) => {
    h.mint.rotateSatKeyset();
    setSystemTime(new Date(Date.now() + 6 * 60_000));
  };
  /** Teach this Manager about a rotated keyset via a 12002 rejection (without expiring TTLs). */
  const rotateByRejection = async (h: BatchMintHarness, triggerId: string) => {
    // Metadata observations have second precision and keep the first observation on ties.
    setSystemTime(new Date(Date.now() + 2_000));
    h.mint.rotateSatKeyset();
    const start = h.mint.requests.length;
    expectMintError(await h.coco.ops.send.execute(triggerId).catch((error: unknown) => error));
    expect(paths(h, start)).toEqual([
      '/v1/swap',
      ...metadataRefresh,
      `/v1/keys/${h.mint.keysetId()}`,
    ]);
    expect((await h.coco.ops.send.get(triggerId))?.state).toBe('rolled_back');
  };
  const sendToken = async (amount = 8) => {
    const sender = await setup();
    await fund(sender, 'sender', amount);
    const { token } = await sender.coco.ops.send.execute(
      await sender.coco.ops.send.prepare({ mintUrl, amount }),
    );
    return { sender, receiver: await setup({ mint: sender.mint }), token };
  };

  it.each([
    ['', 'ok'],
    [' when the refresh fails', 'unavailable'],
  ] as const)(
    'fails a Send with the mint error and releases its inputs%s',
    async (_name, metadataBehavior) => {
      const h = await setup();
      await fund(h, 'fund', 8);
      const prepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
      expect(prepared.needsSwap).toBe(true);
      h.mint.swapRejections.push(keysetInactive);
      h.mint.metadataBehavior = metadataBehavior;
      const start = h.mint.requests.length;

      const error = await h.coco.ops.send.execute(prepared.id).catch((caught: unknown) => caught);

      expectMintError(error);
      expect((await h.coco.ops.send.get(prepared.id))?.state).toBe('rolled_back');
      expect(await readyAmounts(h)).toEqual([8]);
      // A failed refresh stops at the info request and changes nothing about the outcome.
      expect(paths(h, start)).toEqual(
        metadataBehavior === 'ok' ? ['/v1/swap', ...metadataRefresh] : ['/v1/swap', '/v1/info'],
      );
    },
  );

  it('cancels a second prepared Send after the first learns of keyset rotation', async () => {
    const h = await setup();
    await fund(h, 'first', 8);
    await fund(h, 'second', 8);
    const first = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const second = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const originalKeyset = h.mint.keysetId();
    const counter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
    expect(counter).not.toBeNull();
    await rotateByRejection(h, first.id);
    const start = h.mint.requests.length;
    const events = listen(h, ['proofs:released', 'send:rolled-back']);

    const error = await h.coco.ops.send.execute(second.id).catch((caught: unknown) => caught);

    expectCancelled(error, 'send', second.id, originalKeyset);
    expect(await h.coco.ops.send.get(second.id)).toMatchObject({
      state: 'rolled_back',
      inputProofSecrets: second.inputProofSecrets,
      outputData: second.outputData,
    });
    expect(await readyAmounts(h)).toEqual([8, 8]);
    expect(events).toEqual(['proofs:released', 'send:rolled-back']);
    // Retrying reports the cancelled state and changes nothing.
    await expect(h.coco.ops.send.execute(second.id)).rejects.toThrow('rolled_back');
    expect(events).toHaveLength(2);
    expect(paths(h, start)).toEqual([]);
    // The cancelled Output Allocation stays consumed (ADR-0019).
    expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(counter);

    // A proof on the retired keyset can fund a fresh swap onto the new keyset.
    const fresh = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect((await h.coco.ops.send.execute(fresh)).operation.state).toBe('pending');
  });

  it('retains the inputs and exact request of an uncertain Send across rotation and recovery', async () => {
    const h = await setup();
    await fund(h, 'first', 8);
    const uncertain = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    h.mint.swapRejections.push({ code: 11004, detail: 'Outputs are pending' });
    await expect(h.coco.ops.send.execute(uncertain)).rejects.toThrow();
    rotateKeyset(h);
    await h.coco.ops.send.recovery.run();

    expect(await h.coco.ops.send.get(uncertain.id)).toMatchObject({
      state: 'executing',
      inputProofSecrets: uncertain.inputProofSecrets,
      outputData: uncertain.outputData,
    });
    await expect(h.coco.ops.send.cancel(uncertain.id)).rejects.toThrow();
    expect(await readyAmounts(h)).toEqual([]);
  });

  it('cancels a prepared Receive when its output keyset has rotated', async () => {
    const { receiver, token } = await sendToken();
    const prepared = await receiver.coco.ops.receive.prepare({ token });
    const originalKeyset = receiver.mint.keysetId();
    rotateKeyset(receiver);
    const start = receiver.mint.requests.length;
    const events = listen(receiver, ['receive-op:rolled-back']);

    const error = await receiver.coco.ops.receive
      .execute(prepared.id)
      .catch((caught: unknown) => caught);

    expectCancelled(error, 'receive', prepared.id, originalKeyset);
    expect(await receiver.coco.ops.receive.get(prepared.id)).toMatchObject({
      state: 'rolled_back',
      outputData: prepared.outputData,
    });
    expect(events).toEqual(['receive-op:rolled-back']);
    expect(paths(receiver, start)).toEqual([
      ...metadataRefresh,
      `/v1/keys/${receiver.mint.keysetId()}`,
    ]);
    // The token was never submitted, so a fresh Receive claims it on the new keyset.
    const fresh = await receiver.coco.ops.receive.prepare({ token });
    expect((await receiver.coco.ops.receive.execute(fresh.id)).state).toBe('finalized');
  });

  it('replays a possibly submitted Receive on its saved keyset after rotation', async () => {
    const { receiver, token } = await sendToken();
    const prepared = await receiver.coco.ops.receive.prepare({ token });
    receiver.mint.swapRejections.push({ code: 11004, detail: 'Outputs pending' });
    receiver.mint.restoredProofState = 'PENDING';
    const start = receiver.mint.requests.length;
    await expect(receiver.coco.ops.receive.execute(prepared.id)).rejects.toThrow('Outputs pending');
    const initialRequests = receiver.mint.requests
      .slice(start)
      .filter(({ path }) => path === '/v1/swap');
    expect(initialRequests).toHaveLength(1);
    rotateKeyset(receiver);

    receiver.mint.restoredProofState = 'UNSPENT';
    const recoveryStart = receiver.mint.requests.length;
    const recovered = await receiver.coco.ops.receive.refresh(prepared.id);
    expect(recovered).toMatchObject({ state: 'executing', outputData: prepared.outputData });
    expect(
      receiver.mint.requests.slice(recoveryStart).filter(({ path }) => path === '/v1/swap'),
    ).toEqual(initialRequests);
  });

  it('uses the Batch Mint admission wallet if a listener learns of rotation before submission', async () => {
    const h = await setup();
    const originalKeyset = h.mint.keysetId();
    for (const quote of ['a', 'b'])
      await h.quote({ quote, method: 'bolt11', amount: 8, amountPaid: 8 });
    h.coco.on('batch-mint-op:executing', async () => {
      rotateKeyset(h);
      await h.coco.mint.addMint(mintUrl);
    });
    h.mint.batchBehaviors.push(keysetInactive);

    const result = await h.coco.ops.mint.batch.execute({
      mintUrl,
      method: 'bolt11',
      members: [{ quoteId: 'a' }, { quoteId: 'b' }],
    });
    expect((await h.repo.keysetRepository.getKeysetById(mintUrl, originalKeyset))?.active).toBe(
      false,
    );
    expect(result.state === 'failed' && result.terminalFailure.code).toBe('12002');
    expect(h.mint.batchRequests).toHaveLength(1);
  });

  it.each(['bolt11', 'bolt12', 'onchain'] as const)(
    'claims the %s quote on the current keyset after a rejection clears the cached wallet on rotation',
    async (method) => {
      const h = await setup();
      await fund(h, 'fund', 8);
      const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
      await h.quote({
        quote: 'q',
        method,
        amountPaid: 4,
        ...(method === 'bolt11' ? { amount: 4 } : { pubkey: ownedKey.publicKeyHex }),
      });
      const prepared = await h.coco.ops.mint.prepare({
        quote: { mintUrl, method, quoteId: 'q' },
        amount: 4,
      });
      // Learn of rotation via rejection (not TTL expiry) so WalletService cache invalidation is exercised.
      await rotateByRejection(h, trigger.id);
      const start = h.mint.requests.length;

      const executed = await h.coco.ops.mint.execute(prepared.id);

      expect(executed).toMatchObject({ id: prepared.id, quoteId: 'q', state: 'finalized' });
      // Reusable quotes are checked before the request; the metadata is not fetched again.
      expect(paths(h, start)).toEqual([
        ...(method === 'bolt11' ? [] : [`/v1/mint/quote/${method}/q`]),
        `/v1/mint/${method}`,
      ]);
      const outputs = (h.mint.requests.at(-1)!.body as { outputs: Array<{ id: string }> }).outputs;
      expect(new Set(outputs.map(({ id }) => id))).toEqual(new Set([h.mint.keysetId()]));
      expect(await readyAmounts(h)).toEqual([4, 8]);
    },
  );

  it.each([
    ['pre-swap', 8, 0, true],
    ['direct payment with change', 16, 13, false],
  ] as const)(
    'cancels a prepared Melt and releases its inputs after rotation before %s',
    async (_label, funding, reserve, needsSwap) => {
      const h = await setup();
      await fund(h, 'melt-input', funding);
      await storeMeltQuote(h, reserve);
      const prepared = await h.coco.ops.melt.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
      });
      expect(prepared.needsSwap).toBe(needsSwap);
      const originalKeyset = h.mint.keysetId();
      rotateKeyset(h);
      const start = h.mint.requests.length;
      const events = listen(h, ['proofs:released', 'melt-op:rolled-back']);

      const error = await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught);

      expectCancelled(error, 'melt', prepared.id, originalKeyset);
      expect((await h.coco.ops.melt.get(prepared.id))?.state).toBe('rolled_back');
      expect(await readyAmounts(h)).toEqual([funding]);
      expect(events).toEqual(['proofs:released', 'melt-op:rolled-back']);
      expect(paths(h, start)).toEqual([...metadataRefresh, `/v1/keys/${h.mint.keysetId()}`]);
    },
  );

  it('cancels a prepared Melt from committed keyset activity a cached Wallet has not seen', async () => {
    const h = await setup();
    await fund(h, 'melt-input', 8);
    await storeMeltQuote(h);
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    const keysetId = h.mint.keysetId();
    // A metadata refresh committed by another workflow, without clearing the Wallet cache.
    const stored = (await h.repo.keysetRepository.getKeysetById(mintUrl, keysetId))!;
    await h.repo.keysetRepository.updateKeyset({ ...stored, active: false });
    const start = h.mint.requests.length;

    const error = await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught);

    expectCancelled(error, 'melt', prepared.id, keysetId);
    expect((await h.coco.ops.melt.get(prepared.id))?.state).toBe('rolled_back');
    expect(await readyAmounts(h)).toEqual([8]);
    expect(paths(h, start)).toEqual([]);
  });

  it('releases Melt inputs when the last keyset retires and a rollback listener retries', async () => {
    const h = await setup();
    await fund(h, 'melt-input', 8);
    await storeMeltQuote(h);
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    const keysetId = h.mint.keysetId();
    h.mint.keysets.find(({ keys }) => keys.keysetId === keysetId)!.active = false;
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    const start = h.mint.requests.length;
    let retryError: unknown;
    h.coco.on('melt-op:rolled-back', async ({ operationId }) => {
      retryError = await h.coco.ops.melt.execute(operationId).catch((error: unknown) => error);
    });

    const error = await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught);

    expectCancelled(error, 'melt', prepared.id, keysetId);
    expect(retryError).toBeInstanceOf(Error);
    expect((retryError as Error).message).toContain('rolled_back');
    expect(await readyAmounts(h)).toEqual([8]);
    expect(paths(h, start)).toEqual(metadataRefresh);
  });

  it('cancels a prepared Send when keyset retirement commits after its metadata read', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
    const prepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const keysetId = h.mint.keysetId();
    // Execution refreshes stale metadata that still shows the keyset active. Before it authorizes
    // the swap, another commit retires the keyset.
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    h.coco.on('mint:updated', async () => {
      const stored = (await h.repo.keysetRepository.getKeysetById(mintUrl, keysetId))!;
      await h.repo.keysetRepository.updateKeyset({ ...stored, active: false });
    });
    const start = h.mint.requests.length;

    const error = await h.coco.ops.send.execute(prepared.id).catch((caught: unknown) => caught);

    expectCancelled(error, 'send', prepared.id, keysetId);
    expect(await readyAmounts(h)).toEqual([8]);
    expect(paths(h, start)).toEqual(metadataRefresh);
  });

  it('submits a prepared Send while its output keyset stays active beside a newer one', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
    const prepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const keysetId = h.mint.keysetId();
    // The mint adds a keyset it prefers and keeps the old one active.
    h.mint.rotateSatKeyset();
    h.mint.keysets.find(({ keys }) => keys.keysetId === keysetId)!.active = true;
    const newKeysetId = h.mint.keysets.at(-1)!.keys.keysetId;
    // Coco learns of it on the next stale-metadata refresh.
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    const start = h.mint.requests.length;

    const { operation } = await h.coco.ops.send.execute(prepared.id);

    expect(operation.state).toBe('pending');
    expect(paths(h, start)).toEqual([...metadataRefresh, `/v1/keys/${newKeysetId}`, '/v1/swap']);
    const stored = await h.repo.keysetRepository.getKeysetsByMintUrl(mintUrl);
    expect(stored.map(({ id, active }) => [id, active])).toEqual(
      expect.arrayContaining([
        [keysetId, true],
        [newKeysetId, true],
      ]),
    );
  });

  it('leaves a prepared Send when its output keyset has no stored metadata', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
    const prepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    await h.repo.keysetRepository.deleteKeyset(mintUrl, h.mint.keysetId());
    const start = h.mint.requests.length;

    const error = await h.coco.ops.send.execute(prepared.id).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(OutputKeysetInactiveError);
    expect(await h.coco.ops.send.get(prepared.id)).toEqual(prepared);
    expect(paths(h, start)).toEqual([]);
  });

  it('leaves a prepared Send when stale metadata cannot be refreshed, then cancels on retry', async () => {
    const h = await setup();
    await fund(h, 'first', 8);
    await fund(h, 'second', 8);
    const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const prepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const originalKeyset = h.mint.keysetId();
    await rotateByRejection(h, trigger.id);
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    h.mint.metadataBehavior = 'unavailable';
    const start = h.mint.requests.length;

    const error = await h.coco.ops.send.execute(prepared.id).catch((caught: unknown) => caught);

    expect(error).not.toBeInstanceOf(OutputKeysetInactiveError);
    expect(await h.coco.ops.send.get(prepared.id)).toEqual(prepared);
    expect(paths(h, start)).toEqual(['/v1/info']);

    h.mint.metadataBehavior = 'ok';
    expectCancelled(
      await h.coco.ops.send.execute(prepared.id).catch((caught: unknown) => caught),
      'send',
      prepared.id,
      originalKeyset,
    );
    expect(await readyAmounts(h)).toEqual([8, 8]);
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
    expect(paths(sender, start)).toEqual(['/v1/swap', ...metadataRefresh]);
  });

  it('defers a Melt pre-swap rejection, refreshes metadata, and ignores advertised v3 keysets', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
    await fund(h, 'follow-up', 8);
    await storeMeltQuote(h);
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    expect(prepared.needsSwap).toBe(true);
    // Mint advertises a newer v3 keyset alongside the existing one when it rejects the pre-swap.
    setSystemTime(new Date(Date.now() + 2_000));
    h.mint.advertisedKeysets.push({ id: v3KeysetId, unit: 'sat', active: true, input_fee_ppk: 0 });
    h.mint.swapRejections.push(keysetInactive);
    const start = h.mint.requests.length;

    const error = await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught);

    expectMintError(error);
    const deferred = await h.coco.ops.melt.get(prepared.id);
    expect(deferred?.state).toBe('executing');
    expect(deferred && 'error' in deferred && deferred.error).toBe(keysetInactive.detail);
    expect(paths(h, start)).toEqual(['/v1/swap', ...metadataRefresh]);

    // A follow-up preparation still selects the non-v3 keyset and never fetches v3 keys.
    const next = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect(next.outputData?.send[0]?.blindedMessage.id).toBe(h.mint.keysetId('sat'));
    expect(paths(h, start)).not.toContain(`/v1/keys/${v3KeysetId}`);
  });

  it.each([
    ['submission', keysetInactive, { code: 11004, detail: 'Outputs are pending' }, 12002],
    ['replay', { code: 11004, detail: 'Outputs are pending' }, keysetInactive, 11004],
  ] as const)(
    'leaves a bolt11 Mint Operation executing and refreshes when the %s is rejected for its keyset',
    async (_stage, initialRejection, replayRejection, expectedCode) => {
      const h = await setup();
      await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
      const operation = await h.coco.ops.mint.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
        amount: 8,
      });
      // The submission and the replay that execute() attempts after it.
      h.mint.mintRejections.push(initialRejection, replayRejection);
      const start = h.mint.requests.length;

      const error = await h.coco.ops.mint.execute(operation.id).catch((caught: unknown) => caught);

      expectMintError(error, expectedCode);
      expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('executing');
      expect(paths(h, start)).toEqual([
        '/v1/mint/bolt11',
        '/v1/mint/quote/bolt11/q',
        '/v1/mint/bolt11',
        ...metadataRefresh,
      ]);

      // Operation Recovery replays the same request; its rejection is followed by a refresh too.
      h.mint.mintRejections.push(keysetInactive);
      const recoveryStart = h.mint.requests.length;
      expect((await h.coco.ops.mint.refresh(operation.id)).state).toBe('executing');
      expect(paths(h, recoveryStart)).toEqual([
        '/v1/mint/quote/bolt11/q',
        '/v1/mint/bolt11',
        ...metadataRefresh,
      ]);
    },
  );

  it('fails a Batch Mint Operation on the definitive code 12002', async () => {
    const h = await setup();
    for (const quote of ['a', 'b'])
      await h.quote({ quote, method: 'bolt11', amount: 8, amountPaid: 8 });
    h.mint.batchBehaviors.push(keysetInactive);
    const start = h.mint.requests.length;

    const operation = await h.coco.ops.mint.batch.execute({
      mintUrl,
      method: 'bolt11',
      members: [{ quoteId: 'a' }, { quoteId: 'b' }],
    });

    expect(operation.state === 'failed' && operation.terminalFailure.code).toBe('12002');
    expect(paths(h, start)).toEqual(['/v1/mint/bolt11/batch', ...metadataRefresh]);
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
});
