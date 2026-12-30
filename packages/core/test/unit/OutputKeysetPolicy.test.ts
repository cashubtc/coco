import {
  Amount,
  OutputData,
  createBlindSignatureBls,
  createNewMintKeys,
  deriveKeysetId,
  pointFromHexG1,
  serializeMintKeys,
} from '@cashu/cashu-ts';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mintSwapFixture } from '../../../adapter-tests/src/internal/mintSwap/fixture.ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { ProofValidationError } from '../../models/Error.ts';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote.ts';
import { admitBatchMint } from '../../operations/batchMint/BatchMintTransitions.ts';
import { unblindMeltChange } from '../../operations/melt/MeltChange.ts';
import { beginMeltExecution, prepareMelt } from '../../operations/melt/MeltTransitions.ts';
import { prepareMint, authorizeMintExecution } from '../../operations/mint/MintTransitions.ts';
import {
  beginMintSwapSource,
  prepareMintSwap,
} from '../../operations/mintSwap/MintSwapTransitions.ts';
import {
  beginReceiveExecution,
  prepareReceive,
} from '../../operations/receive/ReceiveTransitions.ts';
import { beginSendExecution, prepareSend } from '../../operations/send/SendTransitions.ts';
import { getOutputKeysetIds } from '../../proofs/KeysetSelection.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import {
  testLegacyMintKeysetId,
  testMintKeypairs,
  testMintKeysetId,
} from '../fixtures/MintMetadata.ts';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';
import { outputKeysetServices } from '../fixtures/OutputKeysetHarness.ts';

const mintUrl = 'https://batch-mint.test';
const method = 'bolt11';
const seed = new Uint8Array(64).fill(5);
const feePpk = 100;
const signingKeys = createNewMintKeys(5, new Uint8Array(32).fill(11), {
  versionByte: 2,
  input_fee_ppk: feePpk,
});
const id = signingKeys.keysetId;
const activeKeys = { id, unit: 'sat', keys: serializeMintKeys(signingKeys.pubKeys) };
const bls = { mintUrl, id, keypairs: activeKeys.keys, feePpk, unit: 'sat', active: true };
const ref = (quoteId: string) => ({ mintUrl, method: 'bolt11' as const, quoteId });
const amount = Amount.from(8);

describe.each(['memory', 'sqlite'] as const)('Output keyset policy (%s)', (adapter) => {
  let database: Database | undefined;
  let h: BatchMintHarness;
  let services: ReturnType<typeof outputKeysetServices>;

  beforeEach(async () => {
    database = adapter === 'sqlite' ? new Database(':memory:') : undefined;
    const repo = database
      ? new SqlStorageRepositories({ database: new SqliteDb({ database }) })
      : new MemoryRepositories();
    h = await createBatchMintHarness({ repo, seed });
    h.mint.keysets.push({ unit: 'sat', active: true, feePpk, keys: signingKeys });
    await repo.keysetRepository.addKeyset(bls);
    services = outputKeysetServices(repo, seed);
  });

  afterEach(async () => {
    setSystemTime();
    await services.mintSwap.dispose();
    await h.dispose();
    h.uninstall();
    database?.close();
  });

  const paid = (quote: string, locked: boolean) =>
    h.quote({
      quote,
      method,
      amount: 8,
      amountPaid: 8,
      pubkey: locked ? ownedKey.publicKeyHex : undefined,
    });
  const ready = async (secret: string, value = 8) => {
    await h.repo.proofRepository.saveProofs(mintUrl, [
      {
        mintUrl,
        id: h.mint.keysetId(),
        state: 'ready',
        unit: 'sat',
        amount: Amount.from(value),
        secret,
        C: testMintKeypairs[1],
      },
    ]);
  };
  const changeFee = (fee: number) => h.repo.keysetRepository.updateKeyset({ ...bls, feePpk: fee });

  it('keeps v3 out of Wallet construction even when the internal query contains both versions', async () => {
    const { wallet, keysetId } = await services.wallet.getWalletWithActiveKeysetId(mintUrl, 'sat');
    expect(keysetId).toBe(h.mint.keysetId());
    expect(wallet.keyChain.getKeysets().map((keyset) => keyset.id)).not.toContain(id);
    await expect(
      services.wallet.getWalletWithActiveKeysetId(mintUrl, 'sat', undefined, {
        allowV3: true,
        requiredKeysetId: id,
      }),
    ).rejects.toBeInstanceOf(ProofValidationError);
  });

  it('skips an active v2 keyset with a matching ID but invalid points in the Wallet cache', async () => {
    const stored = h.repo.keysetRepository;
    await stored.updateKeyset({
      mintUrl,
      id: h.mint.keysetId(),
      unit: 'sat',
      active: false,
      feePpk: 0,
    });
    const broken = { 1: '02' + '00'.repeat(32) };
    const fallback = testLegacyMintKeysetId();
    await stored.addKeyset({ ...bls, id: deriveKeysetId(broken), keypairs: broken, feePpk: 0 });
    await stored.addKeyset({ ...bls, id: fallback, keypairs: testMintKeypairs });
    const result = await services.wallet.getWalletWithActiveKeysetId(mintUrl, 'sat');
    expect(result.keysetId).toBe(fallback);
    expect(result.keys.keys).toEqual(testMintKeypairs);
  });

  it('chooses by the individual quote lock and rechecks the canonical quote and keys before submission', async () => {
    const { mint, runner } = services;
    await paid('open', false);
    await paid('locked', true);
    const input = {
      ...ref('open'),
      operationId: 'stale',
      unit: 'sat',
      seed,
      activeKeys,
      amount,
      now: Date.now(),
    };
    await expect(runner.run((tx) => tx.perform(prepareMint, input))).rejects.toBeInstanceOf(
      ProofValidationError,
    );
    expect(await h.repo.counterRepository.getCounter(mintUrl, id)).toBeNull();
    const open = await mint.prepare(ref('open'), amount);
    const locked = await mint.prepare(ref('locked'), amount);
    expect(getOutputKeysetIds(open.outputData)).toEqual([h.mint.keysetId()]);
    expect(getOutputKeysetIds(locked.outputData)).toEqual([id]);
    const authorization = { operationId: locked.id, now: Date.now() };
    const authorize = () => runner.run((tx) => tx.perform(authorizeMintExecution, authorization));
    await changeFee(0);
    await expect(authorize()).rejects.toBeInstanceOf(ProofValidationError);
    await changeFee(feePpk);
    await paid('locked', false);
    await expect(authorize()).rejects.toBeInstanceOf(ProofValidationError);
    expect((await h.repo.mintOperationRepository.getById(locked.id))?.state).toBe('pending');
    await paid('locked', true);
    expect((await authorize()).operation.state).toBe('executing');
  });

  it('checks every Batch Mint lock before selection and again when admitting the ordered members', async () => {
    const { batch, runner } = services;
    await paid('first', true);
    await paid('last', false);
    const members = [{ quoteId: 'first' }, { quoteId: 'last' }];
    const input = {
      mintUrl,
      method,
      unit: 'sat',
      operationId: 'batch',
      activeKeys,
      seed,
      members,
      now: Date.now(),
    } as const;
    await expect(runner.run((tx) => tx.perform(admitBatchMint, input))).rejects.toBeInstanceOf(
      ProofValidationError,
    );
    expect(await h.repo.counterRepository.getCounter(mintUrl, id)).toBeNull();
    expect((await batch.execute({ mintUrl, method, members })).state).toBe('finalized');
    expect(h.mint.batchRequests).toHaveLength(1);
    expect(new Set(h.mint.batchRequests[0]!.outputs.map((output) => output.id))).toEqual(
      new Set([h.mint.keysetId()]),
    );

    await paid('a', true);
    await paid('b', true);
    const operation = await batch.execute({
      mintUrl,
      method,
      members: [{ quoteId: 'a' }, { quoteId: 'b' }],
    });
    expect(getOutputKeysetIds(operation.outputData)).toEqual([id]);
    // The production Wallet blocks the first dispatch. There is no remote result to recover.
    expect(operation.state).toBe('failed');
    expect(h.mint.batchRequests).toHaveLength(1);
    for (const { quoteId } of operation.members)
      expect(await h.repo.mintQuoteRepository.getMintQuoteReservation(ref(quoteId))).toBeNull();
  });

  it('rolls back Mint and Batch Mint if the output creator switches keysets mid-plan', async () => {
    await paid('one', true);
    await paid('two', true);
    const creator = makeOutputDataCreator({
      createDeterministicData: (value, walletSeed, counter) => [
        OutputData.createSingleDeterministicData(
          Amount.from(value).subtract(4),
          walletSeed,
          counter,
          id,
        ),
        OutputData.createSingleDeterministicData(4, walletSeed, counter + 1, h.mint.keysetId()),
      ],
    });
    const runner = new RepositoryCoreTransactionRunner(h.repo, creator);
    const request = {
      ...ref('one'),
      operationId: 'mixed',
      unit: 'sat',
      seed,
      activeKeys,
      amount,
      now: Date.now(),
    };
    await expect(runner.run((tx) => tx.perform(prepareMint, request))).rejects.toBeInstanceOf(
      ProofValidationError,
    );
    const members = [{ quoteId: 'one' }, { quoteId: 'two' }];
    await expect(
      runner.run((tx) => tx.perform(admitBatchMint, { ...request, members })),
    ).rejects.toBeInstanceOf(ProofValidationError);
    expect(await h.repo.counterRepository.getCounter(mintUrl, id)).toBeNull();
    expect(await h.repo.mintOperationRepository.getById(request.operationId)).toBeNull();
    expect(await h.repo.batchMint.operationRepository.getById(request.operationId)).toBeNull();
  });

  it('pins NUT-11 Send to legacy outputs while bearer Send can select v3', async () => {
    const { send, runner } = services;
    const mint = await h.repo.mintRepository.getMintByUrl(mintUrl);
    await h.repo.mintRepository.updateMint({
      ...mint,
      mintInfo: { ...mint.mintInfo, nuts: { ...mint.mintInfo.nuts, '11': { supported: true } } },
    });
    const target = { unit: 'sat', amount: Amount.from(3) };
    const lock = { method: 'p2pk', methodData: { pubkey: ownedKey.publicKeyHex } } as const;
    const operation = await send.init(mintUrl, target, lock);
    await ready('locked-input');
    await expect(
      runner.run((tx) =>
        tx.perform(prepareSend, {
          operation,
          seed,
          activeKeys,
          forceSwap: true,
        }),
      ),
    ).rejects.toBeInstanceOf(ProofValidationError);
    expect(
      (await h.repo.proofRepository.getProofBySecret(mintUrl, 'locked-input'))?.usedByOperationId,
    ).toBeUndefined();
    const locked = await send.prepare(operation);
    expect(getOutputKeysetIds(locked.outputData)).toEqual([h.mint.keysetId()]);
    await ready('bearer-input');
    const bearer = await send.prepare(await send.init(mintUrl, target));
    expect(getOutputKeysetIds(bearer.outputData)).toEqual([id]);
    const authorization = { operationId: locked.id, updatedAt: Date.now() };
    const begin = () => runner.run((tx) => tx.perform(beginSendExecution, authorization));
    await h.repo.sendOperationRepository.update({ ...locked, outputData: bearer.outputData });
    await expect(begin()).rejects.toBeInstanceOf(ProofValidationError);
    expect((await h.repo.sendOperationRepository.getById(locked.id))?.state).toBe('prepared');
    await h.repo.sendOperationRepository.update(locked);
    const sent = await send.execute(locked);
    expect(sent.token.proofs.every((proof) => proof.id === h.mint.keysetId())).toBe(true);
    const unlocked = await send.execute(bearer);
    expect(unlocked.token.proofs.every((proof) => proof.id === id)).toBe(true);
  });

  it('reclaims a pending bearer Send from a retired input keyset onto v3', async () => {
    const { send } = services;
    await ready('exact');
    const prepared = await send.prepare(await send.init(mintUrl, { unit: 'sat', amount }));
    expect(prepared.needsSwap).toBe(false);
    await send.execute(prepared);
    const retired = await h.repo.keysetRepository.getKeysetById(mintUrl, h.mint.keysetId());
    await h.repo.keysetRepository.updateKeyset({ ...retired!, active: false });
    await send.rollback(prepared.id);
    const available = await h.repo.proofRepository.getAvailableProofs(mintUrl, { unit: 'sat' });
    expect(available.map((proof) => proof.id)).toEqual([id]);
    expect(available[0]?.spend_info?.k).toBeDefined();
  });

  it('charges inactive input fees on Receive, and verifies the v3 output again before authorization', async () => {
    const { receive, runner } = services;
    const retired = testMintKeysetId('sat', { input_fee_ppk: 500 });
    await h.repo.keysetRepository.addKeyset({
      mintUrl,
      id: retired,
      unit: 'sat',
      feePpk: 500,
      keypairs: testMintKeypairs,
      active: false,
    });
    const operation = await receive.init({
      mint: mintUrl,
      unit: 'sat',
      proofs: [{ id: retired, amount, secret: 'incoming', C: testMintKeypairs[1] }],
    });
    const input = { operation, activeKeys, seed, updatedAt: Date.now() };
    await changeFee(0);
    await expect(runner.run((tx) => tx.perform(prepareReceive, input))).rejects.toBeInstanceOf(
      ProofValidationError,
    );
    await changeFee(feePpk);
    const prepared = await receive.prepare(operation);
    expect(prepared.fee.toNumber()).toBe(1);
    expect(getOutputKeysetIds(prepared.outputData)).toEqual([id]);
    const authorization = { operationId: prepared.id, updatedAt: Date.now() };
    const begin = () => runner.run((tx) => tx.perform(beginReceiveExecution, authorization));
    await changeFee(0);
    await expect(begin()).rejects.toBeInstanceOf(ProofValidationError);
    expect((await h.repo.receiveOperationRepository.getById(prepared.id))?.state).toBe('prepared');
    await changeFee(feePpk);
    expect((await receive.execute(prepared)).state).toBe('finalized');
    const received = await h.repo.proofRepository.getAvailableProofs(mintUrl, { unit: 'sat' });
    expect(received.every((proof) => proof.id === id && !!proof.spend_info?.k)).toBe(true);
    expect(Amount.sum(received.map((proof) => proof.amount)).toNumber()).toBe(7);
  });

  it('checks both Melt plans before spending, then unblinds NUT-08 change after retirement', async () => {
    const { melt, runner } = services;
    const invoice = 'lnbc1melt';
    await h.repo.meltQuoteRepository.upsertMeltQuote(
      meltQuoteFromBolt11Response(mintUrl, {
        quote: 'melt',
        request: invoice,
        amount: Amount.from(3),
        fee_reserve: Amount.from(1),
        unit: 'sat',
        expiry: 9_999_999_999,
        state: 'UNPAID',
        payment_preimage: null,
      }),
    );
    await ready('melt-input', 16);
    const input = {
      ...ref('melt'),
      operationId: 'stale',
      unit: 'sat',
      methodData: { invoice },
      activeKeys,
      seed,
      now: Date.now(),
    };
    await changeFee(0);
    await expect(runner.run((tx) => tx.perform(prepareMelt, input))).rejects.toBeInstanceOf(
      ProofValidationError,
    );
    await changeFee(feePpk);
    const prepared = await melt.prepareExistingQuote(ref('melt'));
    expect(getOutputKeysetIds(prepared.changeOutputData)).toEqual([id]);
    expect(getOutputKeysetIds(prepared.swapOutputData)).toEqual([id]);
    const authorization = { operationId: prepared.id, now: Date.now() };
    const begin = () => runner.run((tx) => tx.perform(beginMeltExecution, authorization));
    await changeFee(0);
    await expect(begin()).rejects.toBeInstanceOf(ProofValidationError);
    expect((await h.repo.proofRepository.getProofBySecret(mintUrl, 'melt-input'))?.state).toBe(
      'ready',
    );
    await changeFee(feePpk);
    const { operation } = await begin();
    if (operation.state !== 'executing') throw new Error('Expected executing Melt');
    await h.repo.keysetRepository.updateKeyset({ ...bls, active: false });
    const output = operation.changeOutputData.keep[0]!;
    const C_ = createBlindSignatureBls(
      pointFromHexG1(output.blindedMessage.B_),
      signingKeys.privKeys['1']!,
      id,
    ).C_.toHex(true);
    const proofs = unblindMeltChange(
      operation,
      [{ id, amount: Amount.from(1), C_ }],
      await h.repo.keysetRepository.getKeysetsByMintUrl(mintUrl),
    );
    expect(proofs[0]?.id).toBe(id);
    expect(proofs[0]?.spend_info?.k).toBeDefined();
  });

  it('selects and rechecks both v3 Mint Swap children before committing source payment', async () => {
    setSystemTime(new Date(2_000)); // The fixture creates both mints and quotes at 1,000 ms.
    const swap = await mintSwapFixture(h.repo, { input: 16 });
    const { sourceMintUrl, destinationMintUrl, sourceOperationId, destinationOperationId } =
      swap.parent;
    await swap.create();
    const source = { ...bls, mintUrl: sourceMintUrl };
    const destination = { ...bls, mintUrl: destinationMintUrl };
    await h.repo.keysetRepository.addKeyset(source);
    await h.repo.keysetRepository.addKeyset({ ...destination, feePpk: 0 });
    const input = { ...swap.preparation, sourceKeys: activeKeys, destinationKeys: activeKeys };
    await expect(
      swap.runner.run((tx) => tx.perform(prepareMintSwap, input)),
    ).rejects.toBeInstanceOf(ProofValidationError);
    expect(await h.repo.meltOperationRepository.getById(sourceOperationId)).toBeNull();
    expect(await h.repo.counterRepository.getCounter(sourceMintUrl, id)).toBeNull();
    await h.repo.keysetRepository.updateKeyset(destination);
    expect((await services.mintSwap.prepare(swap.parent)).state).toBe('prepared');
    const sourceChild = await h.repo.meltOperationRepository.getById(sourceOperationId);
    const destinationChild = await h.repo.mintOperationRepository.getById(destinationOperationId);
    if (sourceChild?.state !== 'prepared' || destinationChild?.state !== 'pending')
      throw new Error('Missing prepared children');
    expect(getOutputKeysetIds(sourceChild.changeOutputData, sourceChild.swapOutputData)).toEqual([
      id,
    ]);
    expect(getOutputKeysetIds(destinationChild.outputData)).toEqual([id]);
    for (const keyset of [source, destination]) {
      await h.repo.keysetRepository.updateKeyset({ ...keyset, feePpk: 0 });
      await expect(
        swap.runner.run((tx) => tx.perform(beginMintSwapSource, input)),
      ).rejects.toBeInstanceOf(ProofValidationError);
      expect((await h.repo.meltOperationRepository.getById(sourceOperationId))?.state).toBe(
        'prepared',
      );
      await h.repo.keysetRepository.updateKeyset(keyset);
    }
    expect((await swap.runner.run((tx) => tx.perform(beginMintSwapSource, input))).changed).toBe(
      true,
    );
  });

  it('resumes both Mint Swap children on their saved keysets when a higher version appears', async () => {
    setSystemTime(new Date(2_000));
    const swap = await mintSwapFixture(h.repo, { input: 16 });
    await swap.create();
    await swap.prepare();
    for (const url of [swap.parent.sourceMintUrl, swap.parent.destinationMintUrl]) {
      await h.repo.keysetRepository.addKeyset({ ...bls, mintUrl: url });
    }
    const changed = { ...swap.preparation, destinationKeys: activeKeys };
    await expect(
      swap.runner.run((tx) => tx.perform(beginMintSwapSource, changed)),
    ).rejects.toBeInstanceOf(ProofValidationError);
    // Stop at the transport after the source authorization has committed.
    h.mint.swapRejections.push({ code: 11004, detail: 'Outputs pending' });
    const start = h.mint.requests.length;
    expect((await services.mintSwap.execute(swap.parent.id)).state).toBe('source_pending');
    expect(h.mint.requests.slice(start)).toMatchObject([
      {
        path: '/v1/swap',
        body: {
          outputs: expect.arrayContaining([
            expect.objectContaining({ id: swap.preparation.sourceKeys.id }),
          ]),
        },
      },
    ]);
    for (const url of [swap.parent.sourceMintUrl, swap.parent.destinationMintUrl])
      expect(await h.repo.counterRepository.getCounter(url, id)).toBeNull();
  });
});
