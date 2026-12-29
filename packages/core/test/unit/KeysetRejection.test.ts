import { Database } from 'bun:sqlite';
import { tmpdir } from 'node:os';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Amount, createNewMintKeys, deriveKeysetId, serializeMintKeys } from '@cashu/cashu-ts';
import { v3Id, v3Keys, v3Proofs } from '../../../adapter-tests/src/fixtures/v3.ts';
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import {
  MintOperationError,
  OutputKeysetInactiveError,
  ProofValidationError,
} from '../../models/Error.ts';
import type { MintOperation } from '../../operations/mint/MintOperation.ts';
import { beginMeltExecution } from '../../operations/melt/MeltTransitions.ts';
import { beginReceiveExecution } from '../../operations/receive/ReceiveTransitions.ts';
import { beginSendExecution } from '../../operations/send/SendTransitions.ts';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import { createBatchMintHarness, type BatchMintHarness } from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';

/** NUT-00 12002: the mint no longer accepts outputs on this keyset. */
const keysetInactive = { code: 12002, detail: 'Keyset is inactive' };
const outputsPending = { code: 11004, detail: 'Outputs are pending' };
/** BOLT11 test vector from the BOLT11 specification, for 2500u (250,000 sat). */
const invoice =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';

const metadataRefresh = ['/v1/info', '/v1/keysets'];
const mintUrl = 'https://batch-mint.test';
const v3KeysetId = `02${'00'.repeat(32)}`;

/**
 * Keyset rejections, cache coherency, stale invalidation, and retired output keyset handling at
 * the Manager surface: a real Manager over Memory and SQLite repositories and an in-process HTTP mint.
 */
describe.each(['memory', 'sqlite'] as const)('Keyset rejection (%s)', keysetRejectionTests);

function keysetRejectionTests(adapter: 'memory' | 'sqlite') {
  const databases: Database[] = [];
  let directory: string | undefined;
  const harnesses: BatchMintHarness[] = [];
  const installed: FakeBatchMint[] = [];

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.dispose();
    for (const mint of installed.splice(0).reverse()) mint.uninstall();
    for (const database of databases.splice(0)) database.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
    setSystemTime();
  });

  const setup = async (
    options: {
      mint?: FakeBatchMint;
      nut20?: boolean;
      processors?: NonNullable<Parameters<typeof createBatchMintHarness>[0]>['processors'];
    } = {},
  ) => {
    let mint = options.mint;
    if (!mint) {
      mint = new FakeBatchMint();
      if (options.nut20 !== undefined) mint.nut20 = options.nut20;
      mint.install();
      installed.push(mint);
    }
    let repo;
    if (adapter === 'sqlite') {
      directory ??= mkdtempSync(join(tmpdir(), 'coco-rotation-'));
      const database = new Database(join(directory, `${databases.length}.sqlite`), {
        create: true,
      });
      databases.push(database);
      repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
    }
    const harness = await createBatchMintHarness({
      repo,
      mint,
      processors: options.processors,
      seed: options.mint ? new Uint8Array(64).fill(6) : undefined,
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
  const storeMeltQuote = (h: BatchMintHarness, feeReserve = 0, quoteId = 'melt', amount = 3) =>
    h.repo.meltQuoteRepository.upsertMeltQuote(
      meltQuoteFromBolt11Response(mintUrl, {
        quote: quoteId,
        request: invoice,
        amount: Amount.from(amount),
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
  const expectInactiveError = (
    error: unknown,
    operationType: OutputKeysetInactiveError['operationType'],
    operationId: string,
    keysetId: string,
  ) => {
    expect(error).toBeInstanceOf(OutputKeysetInactiveError);
    expect(error).toMatchObject({ operationType, operationId, mintUrl, keysetIds: [keysetId] });
  };
  const rotateKeyset = (h: BatchMintHarness) => {
    h.mint.rotateSatKeyset();
    setSystemTime(new Date(Date.now() + 6 * 60_000));
  };
  const rotateByRejection = async (h: BatchMintHarness, triggerId: string) => {
    h.mint.rotateSatKeyset();
    const start = h.mint.requests.length;
    expectMintError(await h.coco.ops.send.execute(triggerId).catch((error: unknown) => error));
    expect(paths(h, start)).toEqual(['/v1/swap']);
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

  it.each([12000, 12999])(
    'refreshes after %i and skips unknown versions, unusable points and v3',
    async (code) => {
      const h = await setup();
      await fund(h, 'fund', 8);
      const prepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
      h.mint.rotateSatKeyset();
      const current = h.mint.keysetId();
      const unknown = '03' + current.slice(2);
      h.mint.advertisedKeysets.push({ id: unknown, unit: 'sat', active: true, input_fee_ppk: 0 });
      const bad = createNewMintKeys(4, new Uint8Array(32).fill(10));
      bad.pubKeys['1'] = new Uint8Array(33);
      bad.pubKeys['1'][0] = 2;
      bad.keysetId = deriveKeysetId(serializeMintKeys(bad.pubKeys));
      const bls = createNewMintKeys(4, new Uint8Array(32).fill(11), { versionByte: 2 });
      h.mint.keysets.push(
        { unit: 'sat', keys: bad, active: true },
        { unit: 'sat', keys: bls, active: true },
      );
      h.mint.swapRejections.push({ code });
      expectMintError(
        await h.coco.ops.send.execute(prepared.id).catch((error: unknown) => error),
        code,
      );

      const start = h.mint.requests.length;
      await fund(h, 'next', 4);
      expect(paths(h, start)).toEqual([
        ...metadataRefresh,
        `/v1/keys/${current}`,
        `/v1/keys/${bad.keysetId}`,
        '/v1/mint/bolt11',
      ]);
      const stored = await h.repo.keysetRepository.getKeysetsByMintUrl(mintUrl);
      expect(
        stored.filter((keyset) => keyset.active && keyset.unit === 'sat').map(({ id }) => id),
      ).toEqual([current]);
      for (const id of [unknown, bad.keysetId, bls.keysetId])
        expect(stored.some((keyset) => keyset.id === id)).toBe(false);
    },
  );

  it('refuses v3 tokens and new outputs after a timed refresh leaves only v3 active', async () => {
    const h = await setup();
    await h.repo.keysetRepository.addKeyset({
      mintUrl,
      unit: 'sat',
      id: v3Id,
      active: true,
      feePpk: 0,
      keypairs: v3Keys.keys,
    });
    await expect(
      h.coco.wallet.receive({ mint: mintUrl, unit: 'sat', proofs: [v3Proofs().bearer] }),
    ).rejects.toThrow('BLS v3 keysets are not supported');
    h.mint.keysets.find(({ unit }) => unit === 'sat')!.active = false;
    h.mint.advertisedKeysets.push({ id: v3Id, unit: 'sat', active: true, input_fee_ppk: 0 });
    await h.quote({ quote: 'q', method: 'bolt11', amount: 4, amountPaid: 4 });
    setSystemTime(new Date(Date.now() + 6 * 60_000));
    const start = h.mint.requests.length;
    await expect(
      h.coco.ops.mint.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
        amount: 4,
      }),
    ).rejects.toBeInstanceOf(ProofValidationError);
    expect(paths(h, start)).toEqual(metadataRefresh);
    expect(await h.repo.counterRepository.getCounter(mintUrl, v3Id)).toBeNull();
  });

  it('fails a Send with the mint error, releases inputs, and refreshes lazily on the next operation (same second)', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
    const prepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect(prepared.needsSwap).toBe(true);
    h.mint.rotateSatKeyset();
    const start = h.mint.requests.length;

    const error = await h.coco.ops.send.execute(prepared.id).catch((caught: unknown) => caught);

    expectMintError(error);
    expect((await h.coco.ops.send.get(prepared.id))?.state).toBe('rolled_back');
    expect(await readyAmounts(h)).toEqual([8]);
    expect(paths(h, start)).toEqual(['/v1/swap']);

    const nextStart = h.mint.requests.length;
    const fresh = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect(paths(h, nextStart)).toEqual([...metadataRefresh, `/v1/keys/${h.mint.keysetId()}`]);
    expect(fresh.outputData?.send[0]?.blindedMessage.id).toBe(h.mint.keysetId());
    expect((await h.coco.ops.send.execute(fresh.id)).operation.state).toBe('pending');
  });

  it('refuses a second prepared Send with OutputKeysetInactiveError while keeping it prepared and cancellable', async () => {
    const h = await setup();
    await fund(h, 'first', 8);
    await fund(h, 'second', 8);
    const first = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const second = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const saved = await h.coco.ops.send.get(second.id);
    const originalKeyset = h.mint.keysetId();
    const counter = await h.repo.counterRepository.getCounter(mintUrl, originalKeyset);
    await rotateByRejection(h, first.id);

    const start = h.mint.requests.length;
    const error = await h.coco.ops.send.execute(second.id).catch((caught: unknown) => caught);

    expectInactiveError(error, 'send', second.id, originalKeyset);
    expect(paths(h, start)).toEqual([...metadataRefresh, `/v1/keys/${h.mint.keysetId()}`]);
    expect(await h.coco.ops.send.get(second.id)).toEqual(saved);

    await h.coco.ops.send.cancel(second.id);
    expect(await readyAmounts(h)).toEqual([8, 8]);
    expect(await h.repo.counterRepository.getCounter(mintUrl, originalKeyset)).toEqual(counter);

    const fresh = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect((await h.coco.ops.send.execute(fresh)).operation.state).toBe('pending');
  });

  it('submits a prepared Send while its keyset stays active beside a newer preferred one, and rejects missing metadata without OutputKeysetInactiveError', async () => {
    const h = await setup();
    await fund(h, 'fund-1', 8);
    await fund(h, 'fund-2', 8);
    const activePrepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const missingPrepared = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const saved = await h.coco.ops.send.get(missingPrepared.id);
    const keysetId = h.mint.keysetId();
    h.mint.rotateSatKeyset();
    h.mint.keysets.find(({ keys }) => keys.keysetId === keysetId)!.active = true;
    setSystemTime(new Date(Date.now() + 10 * 60_000));

    expect((await h.coco.ops.send.execute(activePrepared.id)).operation.state).toBe('pending');

    await h.repo.keysetRepository.deleteKeyset(mintUrl, keysetId);
    const err = await h.coco.ops.send
      .execute(missingPrepared.id)
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(OutputKeysetInactiveError);
    expect(await h.coco.ops.send.get(missingPrepared.id)).toEqual(saved);
  });

  it('handles Receive keyset rejections, prepared rotation refusal, one-shot receive() cleanup, and replay', async () => {
    const { sender, receiver, token } = await sendToken();
    const prepared = await receiver.coco.ops.receive.prepare({ token });
    sender.mint.swapRejections.push(keysetInactive);
    expectMintError(
      await receiver.coco.ops.receive.execute(prepared.id).catch((caught: unknown) => caught),
    );
    expect((await receiver.coco.ops.receive.get(prepared.id))?.state).toBe('rolled_back');

    // Prepared Receive stays prepared on rotation (preserving callers like PaymentRequestReceiveService).
    const { receiver: r2, token: t2 } = await sendToken();
    const p2 = await r2.coco.ops.receive.prepare({ token: t2 });
    const saved = await r2.coco.ops.receive.get(p2.id);
    const ks2 = r2.mint.keysetId();
    rotateKeyset(r2);
    expectInactiveError(
      await r2.coco.ops.receive.execute(p2.id).catch((caught: unknown) => caught),
      'receive',
      p2.id,
      ks2,
    );
    expect(await r2.coco.ops.receive.get(p2.id)).toEqual(saved);
    await r2.coco.ops.receive.cancel(p2.id);

    // One-shot wallet.receive() cancels automatically if keyset retires between prepare and execute.
    const { receiver: r3, token: t3 } = await sendToken();
    r3.coco.once('receive-op:prepared', () => rotateKeyset(r3));
    expect(await r3.coco.wallet.receive(t3).catch((caught: unknown) => caught)).toBeInstanceOf(
      OutputKeysetInactiveError,
    );
    expect(await r3.coco.ops.receive.listPrepared()).toEqual([]);

    // Possibly submitted Receive still replays on its saved keyset after rotation.
    const { receiver: r4, token: t4 } = await sendToken();
    const p4 = await r4.coco.ops.receive.prepare({ token: t4 });
    r4.mint.swapRejections.push(outputsPending);
    r4.mint.restoredProofState = 'PENDING';
    await expect(r4.coco.ops.receive.execute(p4.id)).rejects.toThrow('Outputs are pending');
    rotateKeyset(r4);
    r4.mint.restoredProofState = 'UNSPENT';
    expect(await r4.coco.ops.receive.refresh(p4.id)).toMatchObject({
      state: 'executing',
      outputData: p4.outputData,
    });
  });

  it('defers Melt pre-swap rejection, ignores v3 keysets on refresh, and refuses retired prepared Melts (including last keyset)', async () => {
    const h = await setup();
    await fund(h, 'fund', 8);
    await fund(h, 'follow-up', 8);
    await storeMeltQuote(h);
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    expect(prepared.needsSwap).toBe(true);
    h.mint.advertisedKeysets.push({ id: v3KeysetId, unit: 'sat', active: true, input_fee_ppk: 0 });
    h.mint.swapRejections.push(keysetInactive);
    const start = h.mint.requests.length;

    expectMintError(await h.coco.ops.melt.execute(prepared.id).catch((caught: unknown) => caught));
    expect((await h.coco.ops.melt.get(prepared.id))?.state).toBe('executing');
    expect(paths(h, start)).toEqual(['/v1/swap']);

    // Next prepare refreshes metadata (marked stale by 12002) and ignores the advertised v3 keyset.
    const nextStart = h.mint.requests.length;
    const next = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    expect(paths(h, nextStart)).toEqual(metadataRefresh);
    expect(next.outputData?.send[0]?.blindedMessage.id).toBe(h.mint.keysetId('sat'));
    expect(paths(h, start)).not.toContain(`/v1/keys/${v3KeysetId}`);

    // Prepared Melt whose last active keyset retires throws OutputKeysetInactiveError and stays prepared.
    const h2 = await setup();
    await fund(h2, 'melt-in', 8);
    await storeMeltQuote(h2);
    const meltOp = await h2.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    const saved = await h2.coco.ops.melt.get(meltOp.id);
    const ks = h2.mint.keysetId();
    h2.mint.keysets.find(({ keys }) => keys.keysetId === ks)!.active = false;
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    expectInactiveError(
      await h2.coco.ops.melt.execute(meltOp.id).catch((caught: unknown) => caught),
      'melt',
      meltOp.id,
      ks,
    );
    expect(await h2.coco.ops.melt.get(meltOp.id)).toEqual(saved);
    await h2.coco.ops.melt.cancel(meltOp.id);
    expect(await readyAmounts(h2)).toEqual([8]);
  });

  it('settles an exact-input Melt without an active keyset when there is no pre-swap or change', async () => {
    const h = await setup();
    await fund(h, 'exact', 16);
    await storeMeltQuote(h, 0, 'melt', 16);
    const prepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    expect(prepared.needsSwap).toBe(false);
    expect(prepared.changeOutputData.keep).toEqual([]);
    h.mint.meltResponse = { quote: 'melt', request: invoice, amount: 16, expiry: 9_999_999_999 };
    h.mint.keysets.find(({ unit }) => unit === 'sat')!.active = false;
    setSystemTime(new Date(Date.now() + 6 * 60_000));
    const start = h.mint.requests.length;

    expect((await h.coco.ops.melt.execute(prepared.id)).state).toBe('finalized');
    expect(paths(h, start)).toEqual([...metadataRefresh, '/v1/melt/bolt11']);
    expect(h.mint.requests.at(-1)?.body).toMatchObject({ quote: 'melt', outputs: [] });
    expect(await readyAmounts(h)).toEqual([]);
  });

  it('refuses prepared Send, Receive and Melt outputs omitted by the mint', async () => {
    const { sender, receiver, token } = await sendToken();
    await fund(sender, 'send', 8);
    await fund(sender, 'melt', 8);
    const send = await sender.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const receive = await receiver.coco.ops.receive.prepare({ token });
    await storeMeltQuote(sender);
    const melt = await sender.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt' },
    });
    const id = sender.mint.keysetId();
    sender.mint.keysets.splice(
      sender.mint.keysets.findIndex((k) => k.keys.keysetId === id),
      1,
    );
    setSystemTime(new Date(Date.now() + 6 * 60_000));
    const start = sender.mint.requests.length;
    for (const [type, ops, prepared] of [
      ['send', sender.coco.ops.send, send],
      ['receive', receiver.coco.ops.receive, receive],
      ['melt', sender.coco.ops.melt, melt],
    ] as const) {
      const error = await ops.execute(prepared.id).catch((caught: unknown) => caught);
      expectInactiveError(error, type, prepared.id, id);
      expect((await ops.get(prepared.id))?.state).toBe('prepared');
    }
    expect(paths(sender, start)).toEqual([...metadataRefresh, ...metadataRefresh]);
  });

  it('keeps WalletService coherent when MintService learns a new keyset before BatchMint or Melt', async () => {
    const h = await setup();
    await fund(h, 'warm', 16);
    for (const quote of ['b1', 'b2'])
      await h.quote({ quote, method: 'bolt11', amount: 4, amountPaid: 4 });
    const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    await rotateByRejection(h, trigger.id);

    // Even inside a mint:updated listener, WalletService already reflects the newly committed keyset.
    const batchFromListener =
      Promise.withResolvers<Awaited<ReturnType<typeof h.coco.ops.mint.batch.execute>>>();
    h.coco.once('mint:updated', async () => {
      batchFromListener.resolve(
        h.coco.ops.mint.batch.execute({
          mintUrl,
          method: 'bolt11',
          members: [{ quoteId: 'b1' }, { quoteId: 'b2' }],
        }),
      );
      await batchFromListener.promise;
    });

    await storeMeltQuote(h, 0, 'melt-new');
    const meltPrepared = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt-new' },
    });

    expect((await batchFromListener.promise).state).toBe('finalized');
    expect(meltPrepared.swapOutputData?.keep[0]?.blindedMessage.id).toBe(h.mint.keysetId());
    expect(h.mint.batchRequests).toHaveLength(1);
  });

  it('allows a metadata listener to reenter Melt execution', async () => {
    const h = await setup();
    await fund(h, 'warm', 8);
    await storeMeltQuote(h, 0, 'melt-reenter');
    const meltOp = await h.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt-reenter' },
    });
    const ks = h.mint.keysetId();
    rotateKeyset(h);
    const listenerError = Promise.withResolvers<unknown>();
    h.coco.once('mint:updated', async () => {
      listenerError.resolve(h.coco.ops.melt.execute(meltOp.id).catch((caught: unknown) => caught));
      await listenerError.promise;
    });

    const outerError = await h.coco.ops.melt.execute(meltOp.id).catch((caught: unknown) => caught);
    expectInactiveError(outerError, 'melt', meltOp.id, ks);
    expectInactiveError(await listenerError.promise, 'melt', meltOp.id, ks);
    expect((await h.coco.ops.melt.get(meltOp.id))?.state).toBe('prepared');
  });

  it('rechecks inactive output keysets inside Send, Receive, and Melt authorization transitions', async () => {
    const { sender, receiver, token } = await sendToken(4);
    await fund(sender, 'warm-send', 8);
    await fund(sender, 'warm-melt', 8);

    const preparedSend = await sender.coco.ops.send.prepare({ mintUrl, amount: 3 });
    await storeMeltQuote(sender, 0, 'melt-tx');
    const preparedMelt = await sender.coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'melt-tx' },
    });
    const preparedReceive = await receiver.coco.ops.receive.prepare({ token });

    // Simulate a concurrent refresh committing keyset retirement right before authorization.
    const ks = sender.mint.keysetId();
    for (const h of [sender, receiver]) {
      const stored = await h.repo.keysetRepository.getKeysetById(mintUrl, ks);
      await h.repo.keysetRepository.updateKeyset({ ...stored!, active: false });
    }

    const senderTx = new RepositoryCoreTransactionRunner(sender.repo);
    const receiverTx = new RepositoryCoreTransactionRunner(receiver.repo);
    expectInactiveError(
      await senderTx
        .run((tx) =>
          tx.perform(beginSendExecution, { operationId: preparedSend.id, updatedAt: Date.now() }),
        )
        .catch((caught: unknown) => caught),
      'send',
      preparedSend.id,
      ks,
    );
    expectInactiveError(
      await senderTx
        .run((tx) =>
          tx.perform(beginMeltExecution, { operationId: preparedMelt.id, now: Date.now() }),
        )
        .catch((caught: unknown) => caught),
      'melt',
      preparedMelt.id,
      ks,
    );
    expectInactiveError(
      await receiverTx
        .run((tx) =>
          tx.perform(beginReceiveExecution, {
            operationId: preparedReceive.id,
            updatedAt: Date.now(),
          }),
        )
        .catch((caught: unknown) => caught),
      'receive',
      preparedReceive.id,
      ks,
    );
    expect((await sender.coco.ops.send.get(preparedSend.id))?.state).toBe('prepared');
    expect((await sender.coco.ops.melt.get(preparedMelt.id))?.state).toBe('prepared');
    expect((await receiver.coco.ops.receive.get(preparedReceive.id))?.state).toBe('prepared');
  });

  it('fails a bolt11 Mint on initial 12002 and lets a fresh operation claim the quote on the new keyset', async () => {
    const h = await setup();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
    const quote = { mintUrl, method: 'bolt11', quoteId: 'q' } as const;
    const original = h.mint.keysetId();
    h.mint.rotateSatKeyset();
    const start = h.mint.requests.length;

    const failed = await h.coco.ops.mint.execute({ quote });

    expect(failed.state).toBe('failed');
    if (failed.state !== 'failed') throw new Error('Expected failed');
    expect(failed.terminalFailure?.code).toBe('12002');
    expect(paths(h, start)).toEqual(['/v1/mint/bolt11']);

    const finalized = await h.coco.ops.mint.execute({ quote });
    expect(finalized.id).not.toBe(failed.id);
    expect((await h.repo.counterRepository.getCounter(mintUrl, original))?.counter).toBe(1);
    expect(finalized.state).toBe('finalized');
    expect(finalized.state === 'finalized' && finalized.outputData.keep[0]?.blindedMessage.id).toBe(
      h.mint.keysetId(),
    );
    expect(await readyAmounts(h)).toEqual([8]);
  });

  it.each(['fresh-cache-12002', 'known-inactive'] as const)(
    'MintOperationProcessor automatically fails a retired Mint and claims on the new keyset (%s)',
    async (mode) => {
      const h = await setup({
        processors: { mintOperationProcessor: { disabled: false } },
      });
      await h.quote({ quote: 'q-auto', method: 'bolt11', amount: 8, amountPaid: 0 });
      const prepared = await h.coco.ops.mint.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'q-auto' },
        amount: 8,
      });
      if (mode === 'fresh-cache-12002') h.mint.rotateSatKeyset();
      else rotateKeyset(h);

      const eventsByOp = new Map<string, string[]>();
      for (const name of [
        'mint-op:pending',
        'mint-op:executing',
        'mint-op:finalized',
        'mint-op:failed',
      ] as const) {
        h.coco.on(name, ({ operationId }) => {
          eventsByOp.set(operationId, [...(eventsByOp.get(operationId) ?? []), name]);
        });
      }

      let reentrantState: string | undefined;
      const mintUpdatedPromise = new Promise<void>((resolve) => {
        h.coco.once('mint:updated', async () => {
          reentrantState = (await h.coco.ops.mint.execute(prepared.id)).state;
          resolve();
        });
      });
      const finalizedPromise = new Promise<MintOperation>((resolve) => {
        h.coco.once('mint-op:finalized', ({ operation }) => resolve(operation));
      });

      h.mint.quotes.get('q-auto')!.amountPaid = 8;
      await h.coco.quotes.mint.refresh({ mintUrl, quoteId: 'q-auto' });
      const [finalized] = await Promise.all([finalizedPromise, mintUpdatedPromise]);

      expect(finalized.state).toBe('finalized');
      expect(finalized.id).not.toBe(prepared.id);
      expect(
        finalized.state === 'finalized' && finalized.outputData.keep[0]?.blindedMessage.id,
      ).toBe(h.mint.keysetId());
      expect((await h.coco.ops.mint.get(prepared.id))?.state).toBe('failed');
      expect(eventsByOp.get(finalized.id)).toEqual(['mint-op:executing', 'mint-op:finalized']);
      expect(reentrantState).toBe('failed');
      expect(await readyAmounts(h)).toEqual([8]);
    },
  );

  it('never fails an ambiguous executing Mint on a rejected recovery replay (ADR-0018)', async () => {
    const h = await setup();
    await h.quote({ quote: 'q-ambig', method: 'bolt11', amount: 8, amountPaid: 8 });
    const quote = { mintUrl, method: 'bolt11', quoteId: 'q-ambig' } as const;
    h.mint.mintRejections.push(outputsPending, keysetInactive);

    const operation = await h.coco.ops.mint.execute({ quote });
    expect(operation.state).toBe('executing');
    expect(h.mint.mintRejections).toEqual([keysetInactive]);
    const stored = await h.coco.ops.mint.refresh(operation.id);
    expect(stored?.state).toBe('executing');
    expect(stored?.state === 'executing' && stored.outputData).toEqual(operation.outputData);
    expect(h.mint.mintRejections).toHaveLength(0);
    expect(h.eventNames()).toEqual(['mint-op:executing']);

    // The 12002 on replay still marked metadata stale for the next operation.
    h.mint.rotateSatKeyset();
    const start = h.mint.requests.length;
    await h.quote({ quote: 'q-next', method: 'bolt11', amount: 4, amountPaid: 4 });
    const next = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q-next' },
      amount: 4,
    });
    expect(paths(h, start)).toEqual([...metadataRefresh, `/v1/keys/${h.mint.keysetId()}`]);
    expect(next.outputData.keep[0]?.blindedMessage.id).toBe(h.mint.keysetId());
    await expect(h.coco.ops.mint.execute({ quote })).rejects.toThrow('not claimable');
    expect(await h.coco.ops.mint.listByQuote(quote)).toHaveLength(1);
  });

  it.each(['restore', 'checkstate'] as const)(
    'keeps an ALREADY_ISSUED Mint recoverable when %s returns 12002 (ADR-0018)',
    async (failingEndpoint) => {
      const h = await setup();
      await h.quote({ quote: 'q-already-issued', method: 'bolt11', amount: 8, amountPaid: 8 });
      const operation = await h.coco.ops.mint.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'q-already-issued' },
        amount: 8,
      });

      const issueRes = await fetch(`${mintUrl}/v1/mint/bolt11`, {
        method: 'POST',
        body: JSON.stringify({
          quote: 'q-already-issued',
          outputs: operation.outputData.keep.map((o) => o.blindedMessage),
        }),
      });
      expect(issueRes.status).toBe(200);

      const rejections =
        failingEndpoint === 'restore' ? h.mint.restoreRejections : h.mint.checkstateRejections;
      rejections.push(keysetInactive, keysetInactive);

      expectMintError(
        await h.coco.ops.mint.execute(operation.id).catch((caught: unknown) => caught),
      );
      expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('executing');

      const finalized = await h.coco.ops.mint.finalize(operation.id);
      expect(finalized.state).toBe('finalized');
      expect(await readyAmounts(h)).toEqual([8]);
    },
  );

  it.each([
    'known retirement',
    'within TTL',
    'last active keyset',
    'interrupted Restore',
    'omitted keyset',
    'historical base64 ID',
  ] as const)('restores a complete Mint without issuance (%s)', async (mode) => {
    const h = await setup();
    await h.quote({ quote: 'q-complete-retired', method: 'bolt11', amount: 8, amountPaid: 8 });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q-complete-retired' },
      amount: 8,
    });
    if (mode === 'historical base64 ID') {
      // Reconstruct a pre-upgrade request already issued using these same signing keys.
      const { keys } = h.mint.keysets.find(({ unit }) => unit === 'sat')!;
      const keypairs = serializeMintKeys(keys.pubKeys);
      keys.keysetId = deriveKeysetId(keypairs, { isDeprecatedBase64: true });
      await h.repo.keysetRepository.addKeyset({
        mintUrl,
        id: keys.keysetId,
        unit: 'sat',
        keypairs,
        active: false,
        feePpk: 0,
      });
      for (const output of operation.outputData.keep) output.blindedMessage.id = keys.keysetId;
      await h.repo.mintOperationRepository.update(operation);
    }
    const originalKeyset = h.mint.keysetId();

    const issueRes = await fetch(`${mintUrl}/v1/mint/bolt11`, {
      method: 'POST',
      body: JSON.stringify({
        quote: 'q-complete-retired',
        outputs: operation.outputData.keep.map((o) => o.blindedMessage),
      }),
    });
    expect(issueRes.status).toBe(200);

    if (mode === 'known retirement') rotateKeyset(h);
    if (mode === 'within TTL') h.mint.rotateSatKeyset();
    if (mode === 'omitted keyset') {
      h.mint.keysets.splice(
        h.mint.keysets.findIndex((k) => k.keys.keysetId === originalKeyset),
        1,
      );
      setSystemTime(new Date(Date.now() + 6 * 60_000));
    }
    if (mode === 'last active keyset') {
      h.mint.keysets.find(({ keys }) => keys.keysetId === originalKeyset)!.active = false;
      setSystemTime(new Date(Date.now() + 6 * 60_000));
    }
    await h.coco.quotes.mint.refresh({ mintUrl, quoteId: 'q-complete-retired' });
    const start = h.mint.requests.length;

    if (mode === 'interrupted Restore') {
      h.mint.restoreRejections.push(keysetInactive, keysetInactive);
      h.mint.quotes.get('q-complete-retired')!.amountIssued = 0;
      await expect(h.coco.ops.mint.execute(operation.id)).rejects.toBeInstanceOf(
        MintOperationError,
      );
      expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('executing');
    }
    const finalized = await h.coco.ops.mint.execute(operation.id);

    expect(finalized.state).toBe('finalized');
    expect(paths(h, start)).not.toContain('/v1/mint/bolt11');
    expect(paths(h, start)).toContain('/v1/restore');
    const proofs = await h.repo.proofRepository.getAvailableProofs(mintUrl, { unit: 'sat' });
    expect(proofs.map((p) => p.amount.toNumber())).toEqual([8]);
    expect(proofs[0]?.id).toBe(originalKeyset);
  });

  it.each(['before', 'during'] as const)(
    'preserves Batch Mint recovery rules when the last keyset retires %s replay',
    async (timing) => {
      const h = await setup();
      for (const quote of ['a', 'b'])
        await h.quote({ quote, method: 'bolt11', amount: 8, amountPaid: 8 });
      h.mint.batchBehaviors.push('issue-then-drop', { code: 20002 });
      const batch = await h.coco.ops.mint.batch.execute({
        mintUrl,
        method: 'bolt11',
        members: [{ quoteId: 'a' }, { quoteId: 'b' }],
      });
      expect(batch.state).toBe('executing');
      const original = h.mint.keysetId();
      const retire = () => {
        h.mint.keysets.find(({ keys }) => keys.keysetId === original)!.active = false;
        setSystemTime(new Date(Date.now() + 6 * 60_000));
      };
      if (timing === 'before') retire();
      else h.mint.onBatchReceived = retire;
      const start = h.mint.requests.length;
      await h.coco.ops.mint.batch.recovery.run();
      const recovered = await h.coco.ops.mint.batch.get(batch.id);
      if (timing === 'before') {
        // ADR-0016 requires an issuance-related replay rejection before Restore.
        expect(recovered?.state).toBe('executing');
        expect(paths(h, start)).not.toContain('/v1/restore');
        expect(h.mint.batchRequests).toHaveLength(1);
        return;
      }
      expect(recovered?.error).toBeUndefined();
      expect(recovered?.state).toBe('finalized');
      expect(paths(h, start)).toContain('/v1/restore');
      expect(h.mint.batchRequests[1]?.outputs).toEqual(h.mint.batchRequests[0]?.outputs);
    },
  );

  it('lets a mint:updated listener join Mint recovery after an ambiguous keyset rejection', async () => {
    const h = await setup();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 8,
    });
    h.mint.mintRejections.push({ code: 12004, detail: 'ambiguous' });
    const nested = Promise.withResolvers<MintOperation>();
    h.coco.once('mint:updated', async () => {
      nested.resolve(h.coco.ops.mint.execute(operation.id));
      await nested.promise;
    });
    expect((await h.coco.ops.mint.execute(operation.id)).state).toBe('finalized');
    expect((await nested.promise).state).toBe('finalized');
    expect(await readyAmounts(h)).toEqual([8]);
  });

  it('allows another Send preparation from the forced refresh after a rejected swap', async () => {
    const h = await setup();
    await fund(h, 'first', 8);
    await fund(h, 'second', 8);
    const trigger = await h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    await rotateByRejection(h, trigger.id);
    const prepare = () => h.coco.ops.send.prepare({ mintUrl, amount: 3 });
    const nested = Promise.withResolvers<Awaited<ReturnType<typeof prepare>>>();
    h.coco.once('mint:updated', async () => {
      nested.resolve(prepare());
      await nested.promise;
    });
    const first = await prepare();
    const second = await nested.promise;
    expect(second.id).not.toBe(first.id);
    for (const op of [first, second])
      expect(op.outputData?.send[0]?.blindedMessage.id).toBe(h.mint.keysetId());
  });

  it('replaces a never-submitted paid Mint when a refresh after 12001 omits its keyset', async () => {
    const h = await setup();
    const prepare = async (quoteId: string) =>
      h.coco.ops.mint.prepare({ quote: { mintUrl, method: 'bolt11', quoteId }, amount: 8 });
    for (const quote of ['q', 'other'])
      await h.quote({ quote, method: 'bolt11', amount: 8, amountPaid: 8 });
    const operation = await prepare('q');
    const other = await prepare('other');
    const original = h.mint.keysetId();
    h.mint.rotateSatKeyset();
    h.mint.keysets.splice(
      h.mint.keysets.findIndex((k) => k.keys.keysetId === original),
      1,
    );
    h.mint.mintRejections.push({ code: 12001, detail: 'unknown' });
    expect((await h.coco.ops.mint.execute(operation.id)).state).toBe('failed');
    const next = await prepare('q');
    expect(next.outputData.keep[0]?.blindedMessage.id).toBe(h.mint.keysetId());
    expect((await h.coco.ops.mint.execute(next.id)).state).toBe('finalized');
    const start = h.mint.requests.length;
    expect(await h.coco.ops.mint.execute(other.id)).toMatchObject({
      state: 'failed',
      terminalFailure: { code: 'output_keyset_inactive', retryable: true },
    });
    expect(paths(h, start)).not.toContain('/v1/mint/bolt11');
    const replacement = await prepare('other');
    expect(replacement.id).not.toBe(other.id);
    expect(replacement.outputData.keep[0]?.blindedMessage.id).toBe(h.mint.keysetId());
    expect((await h.coco.ops.mint.execute(replacement.id)).state).toBe('finalized');
  });

  for (const active of [true, false]) {
    it(`rejects a sat Mint when its legacy output keyset is re-advertised as usd (active: ${active})`, async () => {
      const mint = new FakeBatchMint();
      const sat = mint.keysets.find(({ unit }) => unit === 'sat')!;
      sat.keys = createNewMintKeys(10, new Uint8Array(32).fill(7), { versionByte: 0 });
      mint.install();
      installed.push(mint);
      const h = await setup({ mint });
      await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
      const operation = await h.coco.ops.mint.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
        amount: 8,
      });
      sat.unit = 'usd';
      sat.active = active;
      setSystemTime(new Date(Date.now() + 6 * 60_000));
      const start = mint.requests.length;
      await expect(h.coco.ops.mint.execute(operation.id)).rejects.toBeInstanceOf(
        ProofValidationError,
      );
      expect(await h.repo.keysetRepository.getKeysetById(mintUrl, sat.keys.keysetId)).toMatchObject(
        { unit: 'usd', active },
      );
      expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('pending');
      expect(paths(h, start)).toEqual(metadataRefresh);
    });

    it(`rejects unverified stored output keys before classifying retirement (active: ${active})`, async () => {
      const h = await setup();
      await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
      const operation = await h.coco.ops.mint.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
        amount: 8,
      });
      const id = h.mint.keysetId();
      const keys = h.repo.keysetRepository;
      const stored = await keys.getKeysetById(mintUrl, id);
      await keys.deleteKeyset(mintUrl, id);
      await keys.addKeyset({ ...stored!, active, keypairs: { '1': stored!.keypairs['2']! } });
      const start = h.mint.requests.length;
      await expect(h.coco.ops.mint.execute(operation.id)).rejects.toBeInstanceOf(
        ProofValidationError,
      );
      expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('pending');
      expect(paths(h, start)).toEqual([]);
    });
  }

  it.each(['stored', 'missing'] as const)(
    'does not retire an advertised keyset with contradictory fees (%s keys)',
    async (status) => {
      const h = await setup();
      await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
      const operation = await h.coco.ops.mint.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
        amount: 8,
      });
      const id = h.mint.keysetId();
      const keys = h.repo.keysetRepository;
      if (status === 'missing') await keys.deleteKeyset(mintUrl, id);
      const before = await keys.getKeysetById(mintUrl, id);
      h.mint.keysets.find(({ unit }) => unit === 'sat')!.feePpk = 100;
      setSystemTime(new Date(Date.now() + 6 * 60_000));
      const start = h.mint.requests.length;
      await h.coco.mint.getMintInfo(mintUrl);
      expect(paths(h, start)).toContain(`/v1/keys/${id}`);
      expect(await keys.getKeysetById(mintUrl, id)).toEqual(before);
      expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('pending');
      if (status === 'stored') {
        expect(await h.coco.ops.mint.execute(operation.id)).toMatchObject({
          id: operation.id,
          state: 'finalized',
        });
      } else {
        await expect(h.coco.ops.mint.execute(operation.id)).rejects.toBeInstanceOf(
          ProofValidationError,
        );
        expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('pending');
      }
      expect(h.eventNames()).not.toContain('mint-op:failed');
    },
  );

  it('does not replace a Mint failed for non-retryable quote identity mismatch', async () => {
    const h = await setup();
    await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
    const prepare = () =>
      h.coco.ops.mint.prepare({ quote: { mintUrl, method: 'bolt11', quoteId: 'q' }, amount: 8 });
    const operation = await prepare();
    h.mint.quotes.get('q')!.request = 'different';
    expect((await h.coco.ops.mint.checkPayment(operation.id)).terminalFailure).toMatchObject({
      code: 'invalid_quote',
      retryable: false,
    });
    await expect(prepare()).rejects.toThrow('already tracked');
    await expect(
      h.coco.ops.mint.execute({
        quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      }),
    ).rejects.toThrow('already tracked');
  });

  it('submits a pending Mint on its saved keyset while active even when another active keyset is preferred', async () => {
    const mint = new FakeBatchMint();
    const sat = mint.keysets.find(({ unit }) => unit === 'sat')!;
    sat.keys = createNewMintKeys(10, new Uint8Array(32).fill(41), {
      unit: 'sat',
      input_fee_ppk: 100,
    });
    sat.feePpk = 100;
    mint.install();
    installed.push(mint);
    const h = await setup({ mint });
    const original = mint.keysetId();
    await h.quote({ quote: 'q-orig', method: 'bolt11', amount: 8, amountPaid: 8 });
    const prepared = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q-orig' },
      amount: 8,
    });
    mint.keysets.push({
      unit: 'sat',
      keys: createNewMintKeys(10, new Uint8Array(32).fill(42), { unit: 'sat' }),
      active: true,
    });
    setSystemTime(new Date(Date.now() + 10 * 60_000));

    const executed = await h.coco.ops.mint.execute(prepared.id);
    expect(executed.state).toBe('finalized');
    expect(executed.state === 'finalized' && executed.outputData.keep[0]?.blindedMessage.id).toBe(
      original,
    );
  });

  it('mints a bolt11 quote with exactly one request and handles unlocked/locked quote creation', async () => {
    const h = await setup({ nut20: false });
    const createStart = h.mint.requests.length;
    const quote = await h.coco.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 10 });
    expect(quote.amount?.toNumber()).toBe(10);
    expect(paths(h, createStart)).toEqual(['/v1/mint/quote/bolt11']);
    await expect(
      h.coco.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 10, locked: true }),
    ).rejects.toThrow('NUT-20');

    await h.quote({ quote: 'q', method: 'bolt11', amount: 8, amountPaid: 8 });
    const operation = await h.coco.ops.mint.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: 'q' },
      amount: 8,
    });
    const mintStart = h.mint.requests.length;
    expect((await h.coco.ops.mint.execute(operation.id)).state).toBe('finalized');
    expect(paths(h, mintStart)).toEqual(['/v1/mint/bolt11']);
  });
}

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

  expect(directWalletSites).toEqual(['infra/StrictWallet.ts', 'services/WalletRestoreService.ts']);
});
