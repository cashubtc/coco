import { Amount } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import {
  InactiveOutputKeysetError,
  MintOperationError,
  ProofValidationError,
  ReceiveOperationConflictError,
  SendOperationConflictError,
} from '../../models/Error.ts';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote.ts';
import { MintSwapChildOperationError } from '../../operations/mintSwap/MintSwapErrors.ts';
import type { Plugin } from '../../plugins/types.ts';
import type { WalletService } from '../../services/WalletService.ts';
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

/**
 * Keyset rejections at the Manager boundary: a real Manager over Memory repositories and an
 * in-process HTTP mint. The mint's own error reaches the caller and each flow ends as before; once
 * the outcome is stored, Coco fetches the mint's metadata once.
 */
describe('Keyset rejection', () => {
  const harnesses: BatchMintHarness[] = [];
  const databases: Database[] = [];
  let installed: FakeBatchMint | undefined;

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.dispose();
    for (const database of databases.splice(0)) database.close();
    installed?.uninstall();
    installed = undefined;
    setSystemTime();
  });

  /** A Manager over the shared fake mint, installed on first use. */
  const setup = async (options: { mint?: FakeBatchMint; adapter?: 'memory' | 'sqlite' } = {}) => {
    let mint = options.mint;
    if (!mint) {
      mint = new FakeBatchMint();
      mint.install();
      installed = mint;
    }
    let repo: SqlStorageRepositories | undefined;
    if (options.adapter === 'sqlite') {
      const database = new Database(':memory:');
      databases.push(database);
      repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
      await repo.init();
    }
    const harness = await createBatchMintHarness({
      mint,
      repo,
      seedMint: true,
      seedGetter: options.mint ? async () => new Uint8Array(64).fill(6) : undefined,
    });
    harnesses.push(harness);
    return harness;
  };
  const mintUrl = 'https://batch-mint.test';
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
  const expectInactiveOutputKeysetError = (
    error: unknown,
    operationKind: 'send' | 'receive' | 'melt',
    operationId: string,
    keysetId: string,
  ) => {
    expect(error).toBeInstanceOf(InactiveOutputKeysetError);
    expect(error).toMatchObject({
      name: 'InactiveOutputKeysetError',
      operationKind,
      operationId,
      mintUrl,
      keysetId,
    });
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

  /** An initial rejection teaches this Manager the mint's new keys. */
  const rotateAfterPrepare = async (h: BatchMintHarness, triggerId: string) => {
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

  it.each(['memory', 'sqlite'] as const)(
    'cancels a prepared swap Send on execute after keyset rotation (%s)',
    async (adapter) => {
      const h = await setup({ adapter });
      await fund(h, 'first', 8);
      await fund(h, 'second', 8);
      const first = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
      const second = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
      expect([first, second].map((op) => [op.needsSwap, op.inputAmount.toNumber()])).toEqual([
        [true, 8],
        [true, 8],
      ]);
      const originalKeyset = h.mint.keysetId();
      const counter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
      expect(counter).not.toBeNull();
      await rotateAfterPrepare(h, first.id);

      const observed: Array<{ event: string; locked: boolean; state?: string }> = [];
      h.coco.on('proofs:released', async ({ secrets }) => {
        if (secrets.every((secret) => second.inputProofSecrets.includes(secret))) {
          observed.push({
            event: 'proofs:released',
            locked: h.coco.ops.send.diagnostics.isLocked(second.id),
            state: (await h.coco.ops.send.get(second.id))?.state,
          });
        }
      });
      h.coco.on('send:rolled-back', ({ operationId, operation }) => {
        if (operationId === second.id) {
          observed.push({
            event: 'send:rolled-back',
            locked: h.coco.ops.send.diagnostics.isLocked(second.id),
            state: operation.state,
          });
        }
      });

      const start = h.mint.requests.length;
      const error = await h.coco.ops.send.execute(second.id).catch((caught: unknown) => caught);

      expectInactiveOutputKeysetError(error, 'send', second.id, originalKeyset);
      expect(await h.coco.ops.send.get(second.id)).toMatchObject({
        id: second.id,
        state: 'rolled_back',
        error: `Saved output keyset ${originalKeyset} is inactive`,
      });
      expect(await readyAmounts(h)).toEqual([8, 8]);
      expect(paths(h, start)).toEqual([]);
      expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(counter);
      expect(observed).toEqual([
        { event: 'proofs:released', locked: false, state: 'rolled_back' },
        { event: 'send:rolled-back', locked: false, state: 'rolled_back' },
      ]);

      // A proof on the retired keyset can immediately fund a fresh swap onto the new keyset.
      const fresh = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
      expect((await h.coco.ops.send.execute(fresh)).operation.state).toBe('pending');
    },
  );

  it('keeps an exact-match Send executable after keyset rotation', async () => {
    const h = await setup();
    await fund(h, 'trigger', 8);
    await fund(h, 'exact', 8);
    const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const exact = await h.coco.ops.send.prepare({ mintUrl, amount: 8 });
    expect(exact.needsSwap).toBe(false);
    await rotateAfterPrepare(h, trigger.id);

    const start = h.mint.requests.length;
    const { operation, token } = await h.coco.ops.send.execute(exact.id);
    expect(operation.state).toBe('pending');
    expect(token.proofs).toHaveLength(1);
    expect(paths(h, start)).toEqual([]);
  });

  it('retains the inputs and exact request of an uncertain Send across rotation and recovery', async () => {
    const h = await setup();
    await fund(h, 'first', 8);
    await fund(h, 'second', 8);
    const uncertain = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    h.mint.swapRejections.push({ code: 11004, detail: 'Outputs are pending' });
    await expect(h.coco.ops.send.execute(uncertain)).rejects.toThrow();
    await rotateAfterPrepare(h, trigger.id);
    await h.coco.ops.send.recovery.run();

    expect(await h.coco.ops.send.get(uncertain.id)).toMatchObject({
      state: 'executing',
      inputProofSecrets: uncertain.inputProofSecrets,
      outputData: uncertain.outputData,
    });
    await expect(h.coco.ops.send.cancel(uncertain.id)).rejects.toThrow();
    expect(await readyAmounts(h)).toEqual([8]);
  });

  it.each(['memory', 'sqlite'] as const)(
    'cancels a prepared Receive on execute when its output keyset has rotated (%s)',
    async (adapter) => {
      const sender = await setup();
      await fund(sender, 'sender', 8);
      const { token } = await sender.coco.ops.send.execute(
        await sender.coco.ops.send.prepare({ mintUrl, amount: 8 }),
      );
      const receiver = await setup({ mint: sender.mint, adapter });
      const originalKeyset = receiver.mint.keysetId();
      const prepared = await receiver.coco.ops.receive.prepare({ token });
      await fund(receiver, 'receiver', 8);
      const trigger = await receiver.coco.ops.send.prepare({ mintUrl, amount: 3 });
      await rotateAfterPrepare(receiver, trigger.id);
      const counter = await receiver.repo.counterRepository.getCounter(mintUrl, originalKeyset);
      expect(counter).not.toBeNull();

      const observed: Array<{ event: string; locked: boolean; state?: string }> = [];
      receiver.coco.on('receive-op:rolled-back', ({ operationId, operation }) => {
        if (operationId === prepared.id) {
          observed.push({
            event: 'receive-op:rolled-back',
            locked: receiver.coco.ops.receive.diagnostics.isLocked(prepared.id),
            state: operation.state,
          });
        }
      });

      const start = receiver.mint.requests.length;
      const error = await receiver.coco.ops.receive
        .execute(prepared.id)
        .catch((caught: unknown) => caught);

      expectInactiveOutputKeysetError(error, 'receive', prepared.id, originalKeyset);
      expect(await receiver.coco.ops.receive.get(prepared.id)).toMatchObject({
        id: prepared.id,
        state: 'rolled_back',
        error: `Saved output keyset ${originalKeyset} is inactive`,
      });
      expect(paths(receiver, start)).toEqual([]);
      expect(await receiver.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(
        counter,
      );
      expect(observed).toEqual([
        { event: 'receive-op:rolled-back', locked: false, state: 'rolled_back' },
      ]);
    },
  );

  it('replays a possibly submitted Receive on its saved keyset after rotation', async () => {
    const sender = await setup();
    await fund(sender, 'sender', 8);
    const { token } = await sender.coco.ops.send.execute(
      await sender.coco.ops.send.prepare({ mintUrl, amount: 8 }),
    );
    const receiver = await setup({ mint: sender.mint });
    const prepared = await receiver.coco.ops.receive.prepare({ token });
    await fund(receiver, 'receiver', 8);
    const trigger = await receiver.coco.ops.send.prepare({ mintUrl, amount: 3 });
    receiver.mint.swapRejections.push({ code: 11004, detail: 'Outputs pending' });
    receiver.mint.restoredProofState = 'PENDING';
    const start = receiver.mint.requests.length;
    await expect(receiver.coco.ops.receive.execute(prepared.id)).rejects.toThrow('Outputs pending');
    const initialRequests = receiver.mint.requests
      .slice(start)
      .filter(({ path }) => path === '/v1/swap');
    expect(initialRequests).toHaveLength(1);
    await rotateAfterPrepare(receiver, trigger.id);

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
    await fund(h, 'fund', 8);
    const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    for (const quote of ['a', 'b'])
      await h.quote({ quote, method: 'bolt11', amount: 8, amountPaid: 8 });
    h.coco.on('batch-mint-op:executing', () => rotateAfterPrepare(h, trigger.id));
    h.mint.batchBehaviors.push(keysetInactive);
    const result = await h.coco.ops.mint.batch.execute({
      mintUrl,
      method: 'bolt11',
      members: [{ quoteId: 'a' }, { quoteId: 'b' }],
    });
    expect((await h.coco.ops.send.get(trigger.id))?.state).toBe('rolled_back');
    expect(result.state === 'failed' && result.terminalFailure.code).toBe('12002');
    expect(h.mint.batchRequests).toHaveLength(1);
  });

  it.each(['bolt11', 'bolt12', 'onchain'] as const)(
    'reallocates and issues a pending %s quote claim once when its output keyset has rotated',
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
      const originalKeyset = h.mint.keysetId();
      const originalCounter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
      expect(originalCounter).not.toBeNull();
      expect(prepared.outputData.keep.every((o) => o.blindedMessage.id === originalKeyset)).toBe(
        true,
      );

      await rotateAfterPrepare(h, trigger.id);
      const rotatedKeyset = h.mint.keysetId();
      expect(rotatedKeyset).not.toBe(originalKeyset);
      expect(await h.repo.counterRepository.getCounter(mintUrl, rotatedKeyset)).toBeNull();

      const start = h.mint.requests.length;
      const executed = await h.coco.ops.mint.execute(prepared.id);

      expect(executed.state).toBe('finalized');
      if (executed.state !== 'finalized') throw new Error('Expected finalized operation');
      expect(executed.id).toBe(prepared.id);
      expect(executed.quoteId).toBe(prepared.quoteId);
      expect(executed.amount.equals(prepared.amount)).toBe(true);
      expect(executed.unit).toBe(prepared.unit);
      expect(executed.pubkey).toBe(prepared.pubkey);
      expect(executed.outputData).not.toEqual(prepared.outputData);
      expect(executed.outputData.keep.every((o) => o.blindedMessage.id === rotatedKeyset)).toBe(
        true,
      );
      expect(paths(h, start)).toEqual(
        method === 'bolt11'
          ? ['/v1/mint/bolt11']
          : [`/v1/mint/quote/${method}/q`, `/v1/mint/${method}`],
      );
      expect(h.mint.quotes.get('q')?.amountIssued).toBe(4);
      expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(
        originalCounter,
      );
      expect((await h.repo.counterRepository.getCounter(mintUrl, rotatedKeyset))?.counter).toBe(
        executed.outputData.keep.length,
      );
      const issuedProofs = await h.repo.proofRepository.getProofsByOperationId(
        mintUrl,
        prepared.id,
      );
      expect(issuedProofs).toHaveLength(executed.outputData.keep.length);
      expect(
        issuedProofs.every((proof) => proof.id === rotatedKeyset && proof.state === 'ready'),
      ).toBe(true);
      expect(Amount.sum(issuedProofs.map((proof) => proof.amount)).toNumber()).toBe(4);
    },
  );

  it('keeps a pending Mint Operation allocation when its keyset is still active even if a newer keyset is preferred', async () => {
    const mint = new FakeBatchMint(mintUrl, { satFeePpk: 100 });
    mint.install();
    installed = mint;
    const h = await setup({ mint });
    const originalKeyset = h.mint.keysetId();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 4, amountPaid: 4 });
    const prepared = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 4,
    });
    const originalCounter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
    const preferredKeyset = h.mint.addActiveSatKeyset({ feePpk: 0 });
    expect(preferredKeyset).not.toBe(originalKeyset);
    // Advance past the metadata TTL so execution refreshes and sees the cheaper preferred keyset.
    setSystemTime(new Date(Date.now() + 301_000));
    const start = h.mint.requests.length;

    const executed = await h.coco.ops.mint.execute(prepared.id);

    expect(executed.state).toBe('finalized');
    if (executed.state !== 'finalized') throw new Error('Expected finalized operation');
    expect(executed.outputData).toEqual(prepared.outputData);
    expect(executed.outputData.keep.every((o) => o.blindedMessage.id === originalKeyset)).toBe(
      true,
    );
    expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(
      originalCounter,
    );
    expect(await h.repo.counterRepository.getCounter(mintUrl, preferredKeyset)).toBeNull();
    expect(paths(h, start)).toEqual([
      ...metadataRefresh,
      `/v1/keys/${preferredKeyset}`,
      '/v1/mint/bolt11',
    ]);
    const issuedProofs = await h.repo.proofRepository.getProofsByOperationId(mintUrl, prepared.id);
    expect(issuedProofs.every((proof) => proof.id === originalKeyset)).toBe(true);

    // Confirm the newly added cheaper keyset is indeed preferred for fresh preparations.
    await h.quote({ quote: 'q-fresh', method: 'bolt11', amount: 4, amountPaid: 4 });
    const fresh = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q-fresh' },
      amount: 4,
    });
    expect(fresh.outputData.keep.every((o) => o.blindedMessage.id === preferredKeyset)).toBe(true);
  });

  it('honors TTL refresh and reallocates a pending Mint Operation even when the cached Wallet disagrees', async () => {
    const h = await setup();
    const originalKeyset = h.mint.keysetId();
    // Warm the cached Wallet near the end of the mint metadata TTL so the Wallet stays cached
    // after the mint metadata TTL expires.
    setSystemTime(new Date(Date.now() + 290_000));
    await fund(h, 'fund', 8);
    await h.quote({
      quote: 'locked-q',
      method: 'bolt11',
      amount: 4,
      amountPaid: 4,
      pubkey: ownedKey.publicKeyHex,
    });
    const prepared = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'locked-q' },
      amount: 4,
    });
    const originalCounter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
    h.mint.rotateSatKeyset();
    const rotatedKeyset = h.mint.keysetId();
    // 15s later: mint metadata TTL (300s) has expired, while WalletService cache (300s) is fresh.
    setSystemTime(new Date(Date.now() + 15_000));
    const retried: string[] = [];
    for (const event of ['mint:metadata-refreshed', 'counter:updated'] as const) {
      h.coco.on(event, async () => {
        const retry = await h.coco.ops.mint.execute(prepared.id);
        retried.push(`${event}:${retry.state}`);
      });
    }
    const start = h.mint.requests.length;

    const executed = await h.coco.ops.mint.execute(prepared.id);

    expect(retried).toEqual(['mint:metadata-refreshed:finalized', 'counter:updated:finalized']);
    expect(executed.state).toBe('finalized');
    if (executed.state !== 'finalized') throw new Error('Expected finalized operation');
    expect(executed.id).toBe(prepared.id);
    expect(executed.quoteId).toBe('locked-q');
    expect(executed.pubkey).toBe(ownedKey.publicKeyHex);
    expect(executed.outputData.keep.every((o) => o.blindedMessage.id === rotatedKeyset)).toBe(true);
    expect(paths(h, start)).toEqual([
      ...metadataRefresh,
      `/v1/keys/${rotatedKeyset}`,
      '/v1/mint/bolt11',
    ]);
    expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(
      originalCounter,
    );
    expect((await h.repo.counterRepository.getCounter(mintUrl, rotatedKeyset))?.counter).toBe(
      executed.outputData.keep.length,
    );
  });

  it('can replace outputs on an explicitly retired Mint keyset when only its metadata remains', async () => {
    const h = await setup();
    const oldId = h.mint.keysetId();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 4, amountPaid: 4 });
    const op = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 4,
    });
    h.mint.rotateSatKeyset();
    setSystemTime(new Date(Date.now() + 301_000));
    await h.coco.mint.addMint(mintUrl, { trusted: true });
    const repo = h.repo.keysetRepository;
    const retired = await repo.getKeysetById(mintUrl, oldId);
    expect(retired?.active).toBe(false);
    await repo.deleteKeyset(mintUrl, oldId);
    await repo.addKeyset({ ...retired!, keypairs: {} });
    const executed = await h.coco.ops.mint.execute(op.id);
    expect(executed.state).toBe('finalized');
    expect(
      (await h.repo.proofRepository.getProofsByOperationId(mintUrl, op.id)).map((p) => p.id),
    ).toEqual([h.mint.keysetId()]);
  });

  it('keeps a pending Mint Operation pending when no eligible active replacement keyset exists', async () => {
    const h = await setup();
    const originalKeyset = h.mint.keysetId();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 4, amountPaid: 4 });
    const prepared = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 4,
    });
    const originalCounter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
    h.mint.deactivateSatKeysets();
    h.mint.advertisedKeysets.push({
      id: `02${'00'.repeat(32)}`,
      unit: 'sat',
      active: true,
      input_fee_ppk: 0,
    });
    setSystemTime(new Date(Date.now() + 301_000));
    const start = h.mint.requests.length;

    await expect(h.coco.ops.mint.execute(prepared.id)).rejects.toThrow(
      'No eligible active keyset available',
    );
    expect(await h.coco.ops.mint.get(prepared.id)).toEqual(prepared);
    expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(
      originalCounter,
    );
    expect(paths(h, start)).toEqual(metadataRefresh);
  });

  it('keeps a pending Mint Operation pending without reallocating when metadata is unavailable or missing', async () => {
    const h = await setup();
    const originalKeyset = h.mint.keysetId();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 4, amountPaid: 4 });
    const prepared = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 4,
    });
    const originalCounter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);

    // Uncertain metadata refresh failure leaves the operation pending without reallocation.
    h.mint.metadataBehavior = 'unavailable';
    setSystemTime(new Date(Date.now() + 301_000));
    const refreshStart = h.mint.requests.length;
    await expect(h.coco.ops.mint.execute(prepared.id)).rejects.toThrow();
    expect(await h.coco.ops.mint.get(prepared.id)).toEqual(prepared);
    expect(paths(h, refreshStart)).toEqual(['/v1/info']);

    // Missing saved keyset metadata must not reallocate even if another active keyset exists.
    h.mint.metadataBehavior = 'ok';
    const otherActive = h.mint.addActiveSatKeyset();
    setSystemTime(new Date(Date.now() + 2_000));
    await h.coco.mint.addMint(mintUrl, { trusted: true });
    await h.repo.keysetRepository.deleteKeyset(mintUrl, originalKeyset);
    const missingStart = h.mint.requests.length;

    await expect(h.coco.ops.mint.execute(prepared.id)).rejects.toThrow(
      'unavailable in local mint metadata',
    );
    expect(await h.coco.ops.mint.get(prepared.id)).toEqual(prepared);
    expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(
      originalCounter,
    );
    expect(await h.repo.counterRepository.getCounter(mintUrl, otherActive)).toBeNull();
    expect(paths(h, missingStart)).toEqual([]);
  });

  it('does not reallocate an executing Mint Operation during recovery replay after rotation', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
    const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    await h.quote({ quote: 'q', method: 'bolt11', amount: 4, amountPaid: 4 });
    const prepared = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 4,
    });
    const originalKeyset = h.mint.keysetId();
    const originalCounter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
    h.mint.mintRejections.push(
      { code: 11004, detail: 'Outputs are pending' },
      { code: 11004, detail: 'Outputs are pending' },
    );
    await expect(h.coco.ops.mint.execute(prepared.id)).rejects.toThrow('Outputs are pending');
    await rotateAfterPrepare(h, trigger.id);
    const rotatedKeyset = h.mint.keysetId();

    const recovered = await h.coco.ops.mint.refresh(prepared.id);
    expect(recovered).toMatchObject({
      state: 'executing',
      outputData: prepared.outputData,
    });
    expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(
      originalCounter,
    );
    expect(await h.repo.counterRepository.getCounter(mintUrl, rotatedKeyset)).toBeNull();
  });

  it.each([
    ['pre-swap', 'memory', 8, 0, true],
    ['direct payment with change', 'memory', 16, 13, false],
    ['pre-swap', 'sqlite', 8, 0, true],
    ['direct payment with change', 'sqlite', 16, 13, false],
  ] as const)(
    'cancels a prepared Melt on execute after rotation before %s (%s)',
    async (_label, adapter, funding, reserve, needsSwap) => {
      const h = await setup({ adapter });
      await fund(h, 'trigger', 8);
      const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
      await fund(h, 'melt-input', funding);
      await storeMeltQuote(h, reserve);
      const originalKeyset = h.mint.keysetId();
      const prepared = await h.coco.ops.melt.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
      });
      expect(prepared.needsSwap).toBe(needsSwap);
      if (!needsSwap) expect(prepared.changeOutputData.keep.length).toBeGreaterThan(0);
      const counter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
      expect(counter).not.toBeNull();
      await rotateAfterPrepare(h, trigger.id);

      const observed: Array<{ event: string; locked: boolean; state?: string }> = [];
      h.coco.on('proofs:state-changed', ({ secrets, state }) => {
        if (state === 'ready' && secrets.every((s) => prepared.inputProofSecrets.includes(s))) {
          observed.push({
            event: 'proofs:state-changed:ready',
            locked: h.coco.ops.melt.diagnostics.isLocked(prepared.id),
          });
        }
      });
      h.coco.on('proofs:released', ({ secrets }) => {
        if (secrets.every((s) => prepared.inputProofSecrets.includes(s))) {
          observed.push({
            event: 'proofs:released',
            locked: h.coco.ops.melt.diagnostics.isLocked(prepared.id),
          });
        }
      });
      h.coco.on('melt-op:rolled-back', ({ operationId, operation }) => {
        if (operationId === prepared.id) {
          observed.push({
            event: 'melt-op:rolled-back',
            locked: h.coco.ops.melt.diagnostics.isLocked(prepared.id),
            state: operation.state,
          });
        }
      });

      const start = h.mint.requests.length;
      const error = await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught);

      expectInactiveOutputKeysetError(error, 'melt', prepared.id, originalKeyset);
      expect(await h.coco.ops.melt.get(prepared.id)).toMatchObject({
        id: prepared.id,
        state: 'rolled_back',
        error: `Saved output keyset ${originalKeyset} is inactive`,
      });
      expect(await readyAmounts(h)).toEqual([8, funding].sort((a, b) => a - b));
      expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(counter);
      expect(paths(h, start)).toEqual([]);
      expect(observed).toEqual([
        { event: 'proofs:state-changed:ready', locked: false },
        { event: 'proofs:released', locked: false },
        { event: 'melt-op:rolled-back', locked: false, state: 'rolled_back' },
      ]);
    },
  );

  it('cancels a prepared Melt when the mint retires its only keyset without a replacement', async () => {
    const h = await setup();
    await fund(h, 'melt-input', 8);
    await storeMeltQuote(h, 0);
    const originalKeyset = h.mint.keysetId();
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    expect(prepared.needsSwap).toBe(true);
    h.mint.keysets.find((ks) => ks.keys.keysetId === originalKeyset)!.active = false;
    // Advance past metadata and wallet TTL so preflight refreshes from the mint.
    setSystemTime(new Date(Date.now() + 6 * 60 * 1000));

    const start = h.mint.requests.length;
    const error = await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught);

    expectInactiveOutputKeysetError(error, 'melt', prepared.id, originalKeyset);
    expect((await h.coco.ops.melt.get(prepared.id))?.state).toBe('rolled_back');
    expect(await readyAmounts(h)).toEqual([8]);
    expect(paths(h, start)).toEqual(metadataRefresh);
  });

  it.each(['missing-metadata', 'missing-keys', 'invalid-outputs', 'fetch-failure'] as const)(
    'keeps prepared Send, Receive, and Melt prepared on %s',
    async (failureKind) => {
      // Send
      const sendH = await setup();
      await fund(sendH, 'fund', 8);
      const preparedSend = await sendH.coco.ops.send.prepare({ mintUrl, amount: 3 });
      const sendKeysetId = sendH.mint.keysetId();
      if (failureKind === 'missing-metadata') {
        await sendH.repo.keysetRepository.deleteKeyset(mintUrl, sendKeysetId);
      } else if (failureKind === 'missing-keys') {
        const stored = await sendH.repo.keysetRepository.getKeysetById(mintUrl, sendKeysetId);
        await sendH.repo.keysetRepository.deleteKeyset(mintUrl, sendKeysetId);
        await sendH.repo.keysetRepository.addKeyset({
          ...stored!,
          active: false,
          keypairs: {},
        });
      } else if (failureKind === 'invalid-outputs') {
        await sendH.repo.sendOperationRepository.update({
          ...preparedSend,
          outputData: {
            keep: preparedSend.outputData!.keep.map((o) => ({
              ...o,
              blindedMessage: { ...o.blindedMessage, id: '' },
            })),
            send: preparedSend.outputData!.send,
          },
        });
      } else {
        setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
        sendH.mint.metadataBehavior = 'unavailable';
      }
      const sendErr = await sendH.coco.ops.send
        .execute(preparedSend.id)
        .catch((caught: unknown) => caught);
      expect(sendErr).toBeInstanceOf(Error);
      expect(sendErr).not.toBeInstanceOf(InactiveOutputKeysetError);
      if (failureKind === 'invalid-outputs') expect(sendErr).toBeInstanceOf(ProofValidationError);
      expect((await sendH.coco.ops.send.get(preparedSend.id))?.state).toBe('prepared');
      expect(await readyAmounts(sendH)).toEqual([]);
      setSystemTime();

      // Receive
      const sender = await setup();
      await fund(sender, 'sender', 8);
      const { token } = await sender.coco.ops.send.execute(
        await sender.coco.ops.send.prepare({ mintUrl, amount: 8 }),
      );
      const receiveH = await setup({ mint: sender.mint });
      const preparedReceive = await receiveH.coco.ops.receive.prepare({ token });
      const receiveKeysetId = receiveH.mint.keysetId();
      if (failureKind === 'missing-metadata') {
        await receiveH.repo.keysetRepository.deleteKeyset(mintUrl, receiveKeysetId);
      } else if (failureKind === 'missing-keys') {
        const stored = await receiveH.repo.keysetRepository.getKeysetById(mintUrl, receiveKeysetId);
        await receiveH.repo.keysetRepository.deleteKeyset(mintUrl, receiveKeysetId);
        await receiveH.repo.keysetRepository.addKeyset({
          ...stored!,
          active: false,
          keypairs: {},
        });
      } else if (failureKind === 'invalid-outputs') {
        await receiveH.repo.receiveOperationRepository.update({
          ...preparedReceive,
          outputData: {
            keep: preparedReceive.outputData.keep.map((o) => ({
              ...o,
              blindedMessage: { ...o.blindedMessage, id: '' },
            })),
            send: [],
          },
        });
      } else {
        setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
        receiveH.mint.metadataBehavior = 'unavailable';
      }
      const receiveErr = await receiveH.coco.ops.receive
        .execute(preparedReceive.id)
        .catch((caught: unknown) => caught);
      expect(receiveErr).toBeInstanceOf(Error);
      expect(receiveErr).not.toBeInstanceOf(InactiveOutputKeysetError);
      if (failureKind === 'invalid-outputs')
        expect(receiveErr).toBeInstanceOf(ProofValidationError);
      expect((await receiveH.coco.ops.receive.get(preparedReceive.id))?.state).toBe('prepared');
      setSystemTime();

      // Melt
      const meltH = await setup();
      await fund(meltH, 'melt-input', 8);
      await storeMeltQuote(meltH, 0);
      const preparedMelt = await meltH.coco.ops.melt.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
      });
      const meltKeysetId = meltH.mint.keysetId();
      let activeMeltH = meltH;
      if (failureKind === 'missing-metadata') {
        await meltH.repo.keysetRepository.deleteKeyset(mintUrl, meltKeysetId);
        // Restart on the same store so WalletService builds from persisted metadata without re-fetching.
        activeMeltH = await createBatchMintHarness({
          mint: meltH.mint,
          repo: meltH.repo,
          seedMint: false,
        });
        harnesses.push(activeMeltH);
      } else if (failureKind === 'missing-keys') {
        const stored = await meltH.repo.keysetRepository.getKeysetById(mintUrl, meltKeysetId);
        await meltH.repo.keysetRepository.deleteKeyset(mintUrl, meltKeysetId);
        await meltH.repo.keysetRepository.addKeyset({
          ...stored!,
          active: false,
          keypairs: {},
        });
        activeMeltH = await createBatchMintHarness({
          mint: meltH.mint,
          repo: meltH.repo,
          seedMint: false,
        });
        harnesses.push(activeMeltH);
      } else if (failureKind === 'invalid-outputs') {
        await meltH.repo.meltOperationRepository.update({
          ...preparedMelt,
          swapOutputData: {
            keep: preparedMelt.swapOutputData!.keep,
            send: preparedMelt.swapOutputData!.send.map((o) => ({
              ...o,
              blindedMessage: { ...o.blindedMessage, id: '' },
            })),
          },
        });
      } else {
        setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
        meltH.mint.metadataBehavior = 'unavailable';
      }
      const meltErr = await activeMeltH.coco.ops.melt
        .execute(preparedMelt.id)
        .catch((caught: unknown) => caught);
      expect(meltErr).toBeInstanceOf(Error);
      expect(meltErr).not.toBeInstanceOf(InactiveOutputKeysetError);
      if (failureKind === 'invalid-outputs') expect(meltErr).toBeInstanceOf(ProofValidationError);
      expect((await activeMeltH.coco.ops.melt.get(preparedMelt.id))?.state).toBe('prepared');
      expect(await readyAmounts(activeMeltH)).toEqual([]);
    },
  );

  it.each(['send', 'receive', 'melt'] as const)(
    'uses the committed keyset when it retires after %s preflight reads its snapshot',
    async (kind) => {
      const sender = await setup();
      await fund(sender, 'fund', 8);
      const h = kind === 'receive' ? await setup({ mint: sender.mint }) : sender;
      let id: string;
      if (kind === 'send') {
        id = (await h.coco.ops.send.prepare({ mintUrl, amount: 3 })).id;
      } else if (kind === 'receive') {
        const { token } = await sender.coco.ops.send.execute(
          await sender.coco.ops.send.prepare({ mintUrl, amount: 8 }),
        );
        id = (await h.coco.ops.receive.prepare({ token })).id;
      } else {
        await storeMeltQuote(h);
        id = (
          await h.coco.ops.melt.prepare({ quote: { mintUrl, method: 'bolt11', quoteId: 'melt' } })
        ).id;
      }
      const repo = h.repo.keysetRepository;
      const read = repo.getKeysetsByMintUrl.bind(repo);
      const keysetId = h.mint.keysetId();
      repo.getKeysetsByMintUrl = async (url) => {
        const snapshot = await read(url);
        repo.getKeysetsByMintUrl = read;
        // Another Manager commits retirement after this Manager read its active snapshot.
        const saved = snapshot.find((keyset) => keyset.id === keysetId)!;
        await repo.addKeyset({ ...saved, active: false });
        return snapshot;
      };
      const start = h.mint.requests.length;
      const error = await h.coco.ops[kind].execute(id).catch((caught: unknown) => caught);
      expectInactiveOutputKeysetError(error, kind, id, keysetId);
      expect((await h.coco.ops[kind].get(id))?.state).toBe('rolled_back');
      expect(paths(h, start)).toEqual([]);
    },
  );

  it('does not cancel Send, Receive, or Melt when a competing execution advances durable state during preflight', async () => {
    const interceptMetadataFetch = (onInfoFetch: () => Promise<void>) => {
      const baseFetch = globalThis.fetch;
      let fired = false;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (!fired && new URL(String(input)).pathname === '/v1/info') {
          fired = true;
          await onInfoFetch();
        }
        return baseFetch(input, init);
      }) as typeof fetch;
      return () => {
        globalThis.fetch = baseFetch;
      };
    };

    // Send
    const sendH = await setup();
    await fund(sendH, 'fund', 8);
    const preparedSend = await sendH.coco.ops.send.prepare({ mintUrl, amount: 3 });
    sendH.mint.rotateSatKeyset();
    setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
    const sendEvents: string[] = [];
    sendH.coco.on('send:rolled-back', () => {
      sendEvents.push('send:rolled-back');
    });
    const restoreSendFetch = interceptMetadataFetch(async () => {
      await sendH.repo.sendOperationRepository.update({
        ...preparedSend,
        state: 'executing',
        revision: (preparedSend.revision ?? 0) + 1,
        updatedAt: Date.now(),
      });
    });
    try {
      const err = await sendH.coco.ops.send
        .execute(preparedSend.id)
        .catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(SendOperationConflictError);
      expect((await sendH.coco.ops.send.get(preparedSend.id))?.state).toBe('executing');
      expect(await readyAmounts(sendH)).toEqual([]);
      expect(sendEvents).toEqual([]);
    } finally {
      restoreSendFetch();
      setSystemTime();
    }

    // Receive
    const sender = await setup();
    await fund(sender, 'sender', 8);
    const { token } = await sender.coco.ops.send.execute(
      await sender.coco.ops.send.prepare({ mintUrl, amount: 8 }),
    );
    const receiveH = await setup({ mint: sender.mint });
    const preparedReceive = await receiveH.coco.ops.receive.prepare({ token });
    receiveH.mint.rotateSatKeyset();
    setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
    const receiveEvents: string[] = [];
    receiveH.coco.on('receive-op:rolled-back', () => {
      receiveEvents.push('receive-op:rolled-back');
    });
    const restoreReceiveFetch = interceptMetadataFetch(async () => {
      await receiveH.repo.receiveOperationRepository.update({
        ...preparedReceive,
        state: 'executing',
        revision: (preparedReceive.revision ?? 0) + 1,
        updatedAt: Date.now(),
      });
    });
    try {
      const err = await receiveH.coco.ops.receive
        .execute(preparedReceive.id)
        .catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(ReceiveOperationConflictError);
      expect((await receiveH.coco.ops.receive.get(preparedReceive.id))?.state).toBe('executing');
      expect(receiveEvents).toEqual([]);
    } finally {
      restoreReceiveFetch();
      setSystemTime();
    }

    // Melt
    const meltH = await setup();
    await fund(meltH, 'melt-input', 8);
    await storeMeltQuote(meltH, 0);
    const preparedMelt = await meltH.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    meltH.mint.rotateSatKeyset();
    setSystemTime(new Date(Date.now() + 6 * 60 * 1000));
    const meltEvents: string[] = [];
    meltH.coco.on('melt-op:rolled-back', () => {
      meltEvents.push('melt-op:rolled-back');
    });
    const restoreMeltFetch = interceptMetadataFetch(async () => {
      await meltH.repo.meltOperationRepository.update({
        ...preparedMelt,
        state: 'executing',
        updatedAt: Date.now(),
      });
      await meltH.repo.proofRepository.setProofState(
        mintUrl,
        preparedMelt.inputProofSecrets,
        'inflight',
      );
    });
    try {
      const err = await meltH.coco.ops.melt
        .execute(preparedMelt.id)
        .catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(InactiveOutputKeysetError);
      expect((await meltH.coco.ops.melt.get(preparedMelt.id))?.state).toBe('executing');
      expect(await readyAmounts(meltH)).toEqual([]);
      expect(meltEvents).toEqual([]);
    } finally {
      restoreMeltFetch();
      setSystemTime();
    }
  });

  it('does not cancel a prepared Melt child of a stopped Mint Swap when its output keyset is inactive', async () => {
    const h = await setup();
    await fund(h, 'trigger', 8);
    const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    await fund(h, 'melt-input', 8);
    await storeMeltQuote(h, 0);
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    const now = Date.now();
    await h.repo.mintSwap.operationRepository.create({
      id: 'stopped-swap',
      revision: 0,
      sourceMintUrl: mintUrl,
      destinationMintUrl: 'https://destination.test',
      unit: 'sat',
      destinationAmount: Amount.from(3),
      sourceQuote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
      destinationQuote: {
        mintUrl: 'https://destination.test',
        method: 'bolt11',
        quoteId: 'dest-quote',
      },
      sourceOperationId: prepared.id,
      destinationOperationId: 'dest-child',
      paymentRequestHash: '0'.repeat(64),
      createdAt: now,
      updatedAt: now,
      stateEnteredAt: now,
      retry: { attemptCount: 0, lastAttemptAt: null, nextAttemptAt: null, lastError: null },
      state: 'needs_attention',
      lastSafe: {
        state: 'prepared',
        stateEnteredAt: now,
        sourceDebitBounds: {
          minimum: Amount.from(3),
          maximum: Amount.from(3),
          reserved: Amount.from(8),
        },
      },
      attention: {
        reason: 'contradictory_evidence',
        invariant: 'payment_request',
        evidence: { code: 'invoice_mismatch', leg: 'source', observedAt: now },
      },
      attentionAt: now,
    });
    await rotateAfterPrepare(h, trigger.id);

    const start = h.mint.requests.length;
    const error = await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MintSwapChildOperationError);
    expect(error).toMatchObject({ parentOperationId: 'stopped-swap', parentStopped: true });
    expect((await h.coco.ops.melt.get(prepared.id))?.state).toBe('prepared');
    expect(await readyAmounts(h)).toEqual([8]);
    expect(paths(h, start)).toEqual([]);
  });

  it('rolls back a Receive with the mint error', async () => {
    const sender = await setup();
    await fund(sender, 'fund', 8);
    const { token } = await sender.coco.ops.send.execute(
      await sender.coco.ops.send.prepare({ mintUrl, amount: 8 }),
    );
    const receiver = await setup({ mint: sender.mint });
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

  it('defers a Melt whose pre-swap the mint rejects and reports the mint error', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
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
    expect(paths(h, start)).toEqual(['/v1/swap', ...metadataRefresh]);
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
  });

  it('refreshes when only the replay after a failed submission is rejected for its keyset', async () => {
    const h = await setup();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 8,
    });
    const outputsPending = { code: 11004, detail: 'Outputs are pending' };
    // The submission, then the replay that execute() attempts after it.
    h.mint.mintRejections.push(outputsPending, keysetInactive);
    const start = h.mint.requests.length;

    const error = await h.coco.ops.mint.execute(operation.id).catch((caught: unknown) => caught);

    expectMintError(error, outputsPending.code);
    expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('executing');
    expect(paths(h, start)).toEqual([
      '/v1/mint/bolt11',
      '/v1/mint/quote/bolt11/q',
      '/v1/mint/bolt11',
      ...metadataRefresh,
    ]);
  });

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

  it('stays off a v3 keyset the mint advertises after it rejects a Melt pre-swap', async () => {
    const v3KeysetId = `02${'00'.repeat(32)}`;
    const mint = new FakeBatchMint();
    mint.install();
    installed = mint;
    let walletService: WalletService | undefined;
    const plugin: Plugin<['walletService']> = {
      name: 'wallet-service-probe',
      required: ['walletService'],
      onReady: ({ services }) => {
        walletService = services.walletService;
      },
    };
    const h = await createBatchMintHarness({ mint, plugins: [plugin] });
    harnesses.push(h);
    await fund(h, 'fund', 8);
    await storeMeltQuote(h);
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    // The pre-swap runs on the Wallet Service's cached Wallet Instance.
    const { wallet: used } = await walletService!.getWalletWithActiveKeysetId(mintUrl, 'sat');
    // The mint rotates to a v3 keyset, newer and as cheap as the current one.
    mint.advertisedKeysets.push({ id: v3KeysetId, unit: 'sat', active: true, input_fee_ppk: 0 });
    mint.swapRejections.push(keysetInactive);

    expectMintError(await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught));

    expect(used.keyChain.hasKeyset(v3KeysetId)).toBe(false);
    const { wallet, keysetId } = await walletService!.getWalletWithActiveKeysetId(mintUrl, 'sat');
    expect(wallet).not.toBe(used);
    expect(keysetId).toBe(mint.keysetId('sat'));
    expect(wallet.keyChain.hasKeyset(v3KeysetId)).toBe(false);
  });
});

describe('BOLT11 minting over cashu-ts', () => {
  let h: BatchMintHarness;

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });

  it('mints with exactly one request, the mint request', async () => {
    h = await createBatchMintHarness();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl: h.mint.mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 8,
    });
    const start = h.mint.requests.length;

    expect((await h.coco.ops.mint.execute(operation.id)).state).toBe('finalized');

    expect(h.mint.requests.slice(start).map(({ path }) => path)).toEqual(['/v1/mint/bolt11']);
  });

  it('creates an unlocked quote on a mint without NUT-20 and still refuses a locked one', async () => {
    const mint = new FakeBatchMint();
    mint.nut20 = false;
    mint.install();
    h = await createBatchMintHarness({ mint });
    const start = h.mint.requests.length;

    const quote = await h.coco.quotes.mint.create({
      mintUrl: mint.mintUrl,
      method: 'bolt11',
      amount: 10,
    });

    expect(quote.amount?.toNumber()).toBe(10);
    const created = h.mint.requests.slice(start);
    expect(created.map(({ path }) => path)).toEqual(['/v1/mint/quote/bolt11']);
    expect(created[0]!.body).toEqual({ amount: 10, unit: 'sat' });
    await expect(
      h.coco.quotes.mint.create({
        mintUrl: mint.mintUrl,
        method: 'bolt11',
        amount: 10,
        locked: true,
      }),
    ).rejects.toThrow('NUT-20');
    expect(h.mint.requests).toHaveLength(start + 1);
  });
});

describe('BOLT11 quote amount', () => {
  let h: BatchMintHarness;

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });

  it('refuses an unlocked quote the mint creates for another amount than requested', async () => {
    const mint = new FakeBatchMint();
    mint.nut20 = false;
    mint.createdQuoteAmount = 11;
    mint.install();
    h = await createBatchMintHarness({ mint });

    await expect(
      h.coco.quotes.mint.create({ mintUrl: mint.mintUrl, method: 'bolt11', amount: 10 }),
    ).rejects.toThrow('Mint returned a BOLT11 quote for a different amount');
  });
});

describe('Keyset gate', () => {
  it('never holds or selects a v3 keyset the mint advertises, even the newest and cheapest', async () => {
    const v3KeysetId = `02${'00'.repeat(32)}`;
    const mint = new FakeBatchMint();
    mint.advertisedKeysets.push({ id: v3KeysetId, unit: 'sat', active: true, input_fee_ppk: 0 });
    mint.install();
    let walletService: WalletService | undefined;
    const plugin: Plugin<['walletService']> = {
      name: 'wallet-service-probe',
      required: ['walletService'],
      onReady: ({ services }) => {
        walletService = services.walletService;
      },
    };
    const h = await createBatchMintHarness({ mint, plugins: [plugin] });
    try {
      const { wallet, keysetId } = await walletService!.getWalletWithActiveKeysetId(
        mint.mintUrl,
        'sat',
      );

      expect(keysetId).toBe(mint.keysetId('sat'));
      expect(wallet.keyChain.hasKeyset(v3KeysetId)).toBe(false);
    } finally {
      await h.dispose();
      h.uninstall();
    }
  });
});
