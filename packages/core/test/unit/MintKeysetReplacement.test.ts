import { createNewMintKeys } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { MintOperationError } from '../../models/Error.ts';
import type { MintOperation } from '../../operations/mint/MintOperation.ts';
import type { Plugin } from '../../plugins/types.ts';
import type { MintService } from '../../services/MintService.ts';
import type { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { createBatchMintHarness, type BatchMintHarness } from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';

/** What the mint receives when Coco fetches its metadata: info, then its keysets. */
const metadataRefresh = ['/v1/info', '/v1/keysets'];
const outputsPending = { code: 11004, detail: 'Outputs are pending' };

/**
 * A pending Mint Operation whose outputs were planned on a keyset the mint has since deactivated
 * is claimed on the mint's current keyset, at the Manager boundary: a real Manager over Memory
 * repositories and an in-process HTTP mint that rejects outputs on an inactive keyset.
 */
describe('Mint Operation keyset replacement', () => {
  const harnesses: BatchMintHarness[] = [];
  let mint: FakeBatchMint;

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.dispose();
    mint?.uninstall();
    setSystemTime();
  });

  /** A Manager over `mint`, optionally reopening `repo` as after a restart. */
  const open = async (repo?: MemoryRepositories) => {
    let mintService: MintService | undefined;
    const probe: Plugin<['mintService']> = {
      name: 'mint-service-probe',
      required: ['mintService'],
      onReady: ({ services }) => {
        mintService = services.mintService;
      },
    };
    const h = await createBatchMintHarness({ mint, repo, plugins: [probe] });
    harnesses.push(h);
    /** Learn the mint's current keysets now, without touching the cached Wallet Instance. */
    const learnKeysets = async () => {
      // Metadata observations have second precision and keep the first observation on ties.
      setSystemTime(new Date(Date.now() + 2_000));
      await mintService!.refreshAndCommit(mint.mintUrl);
    };
    return Object.assign(h, { learnKeysets });
  };
  const setup = async () => {
    mint = new FakeBatchMint();
    mint.install();
    return open();
  };

  const quoteRef = { mintUrl: 'https://batch-mint.test', method: 'bolt11' as const };
  const paths = (start: number) => mint.requests.slice(start).map(({ path }) => path);
  const mintBodies = (start: number) =>
    mint.requests
      .slice(start)
      .filter(({ path }) => path === '/v1/mint/bolt11')
      .map(({ body }) => (body as { outputs: Array<{ id: string; B_: string }> }).outputs);
  const blinded = (operation: MintOperation) =>
    operation.state === 'init'
      ? []
      : operation.outputData.keep.map((output) => output.blindedMessage.B_);
  const keysetIds = (operation: MintOperation) =>
    operation.state === 'init'
      ? []
      : [...new Set(operation.outputData.keep.map((output) => output.blindedMessage.id))];
  const counter = async (h: BatchMintHarness, keysetId: string) =>
    (await h.repo.counterRepository.getCounter(quoteRef.mintUrl, keysetId))?.counter;
  const readyTotal = async (h: BatchMintHarness) =>
    (await h.repo.proofRepository.getAvailableProofs(quoteRef.mintUrl, { unit: 'sat' })).reduce(
      (sum, proof) => sum + proof.amount.toNumber(),
      0,
    );
  const prepare = async (h: BatchMintHarness, quoteId: string, amount = 8) => {
    await h.quote({ quote: quoteId, method: 'bolt11', amount, amountPaid: amount });
    return h.coco.ops.mint.prepare({ quote: { ...quoteRef, quoteId }, amount });
  };

  it('submits the original outputs while their keyset is active, though another is preferred', async () => {
    mint = new FakeBatchMint();
    // A keyset ID commits to the fee the mint advertises for it.
    const sat = mint.keysets.find(({ unit }) => unit === 'sat')!;
    sat.keys = createNewMintKeys(10, new Uint8Array(32).fill(41), {
      unit: 'sat',
      input_fee_ppk: 100,
    });
    sat.feePpk = 100;
    mint.install();
    const h = await open();
    const original = mint.keysetId();
    const prepared = await prepare(h, 'q');
    mint.keysets.push({
      unit: 'sat',
      keys: createNewMintKeys(10, new Uint8Array(32).fill(42), { unit: 'sat' }),
      active: true,
    });
    await h.learnKeysets();
    // A new operation now prefers the fee-free keyset.
    const preferred = await prepare(h, 'r');
    expect(keysetIds(preferred)).not.toEqual([original]);
    const start = mint.requests.length;

    const executed = await h.coco.ops.mint.execute(prepared.id);

    expect(executed.state).toBe('finalized');
    expect(blinded(executed)).toEqual(blinded(prepared));
    expect(paths(start)).toEqual(['/v1/mint/bolt11']);
    expect(mintBodies(start)[0]!.map(({ B_ }) => B_)).toEqual(blinded(prepared));
    expect(mintBodies(start)[0]!.every(({ id }) => id === original)).toBe(true);
  });

  it('replaces outputs on an inactive keyset through a rebuilt Wallet Instance, without a metadata request', async () => {
    const h = await setup();
    // Funding builds and caches a Wallet Instance on the original keyset.
    const funding = await prepare(h, 'fund');
    expect((await h.coco.ops.mint.execute(funding.id)).state).toBe('finalized');
    const original = mint.keysetId();
    const prepared = await prepare(h, 'q');
    const originalCounter = await counter(h, original);
    mint.rotateSatKeyset();
    await h.learnKeysets();
    const counterEvents: unknown[] = [];
    let retryState: MintOperation['state'] | undefined;
    h.coco.on('counter:updated', async (payload) => {
      counterEvents.push(payload);
      retryState = (await h.coco.ops.mint.execute(prepared.id)).state;
    });
    const eventStart = h.events.length;
    const start = mint.requests.length;

    const executed = await h.coco.ops.mint.execute(prepared.id);

    expect(executed.state).toBe('finalized');
    expect(executed.id).toBe(prepared.id);
    expect(executed.quoteId).toBe('q');
    expect(executed.amount.toNumber()).toBe(8);
    expect(keysetIds(executed)).toEqual([mint.keysetId()]);
    expect(paths(start)).toEqual(['/v1/mint/bolt11']);
    expect(mintBodies(start)[0]!.map(({ B_ }) => B_)).toEqual(blinded(executed));
    // The original positions stay consumed; the replacement is one new allocation.
    expect(await counter(h, original)).toBe(originalCounter);
    const replacementCounter = await counter(h, mint.keysetId());
    expect(replacementCounter).toBe(blinded(executed).length);
    expect(retryState).toBe('finalized');
    expect(counterEvents).toEqual([
      { mintUrl: quoteRef.mintUrl, keysetId: mint.keysetId(), counter: replacementCounter },
    ]);
    expect(
      h.events
        .slice(eventStart)
        .map(({ event }) => event)
        .filter((event) => event !== 'history:updated'),
    ).toEqual(['mint-op:executing', 'mint-op:finalized']);
    expect(await readyTotal(h)).toBe(16);
  });

  it('learns of the rotation through the usual metadata refresh once its snapshot is stale', async () => {
    const h = await setup();
    const prepared = await prepare(h, 'q');
    mint.rotateSatKeyset();
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    const start = mint.requests.length;

    const executed = await h.coco.ops.mint.execute(prepared.id);

    expect(executed.state).toBe('finalized');
    expect(keysetIds(executed)).toEqual([mint.keysetId()]);
    expect(paths(start)).toEqual([
      ...metadataRefresh,
      `/v1/keys/${mint.keysetId()}`,
      '/v1/mint/bolt11',
    ]);
  });

  it('stays pending without a request or an allocation when no keyset can replace the outputs', async () => {
    const h = await setup();
    const prepared = await prepare(h, 'q');
    const original = mint.keysetId();
    mint.keysets.find(({ unit, active }) => unit === 'sat' && active)!.active = false;
    await h.learnKeysets();
    const counterBefore = await counter(h, original);
    const start = mint.requests.length;

    await expect(h.coco.ops.mint.execute(prepared.id)).rejects.toThrow('No active keyset');

    expect(await h.coco.ops.mint.get(prepared.id)).toEqual(prepared);
    expect(paths(start)).toEqual([]);
    expect(await counter(h, original)).toBe(counterBefore);
  });

  /** Replan onto a new keyset, then leave the submission and its replay inconclusive. */
  const executeInconclusively = async (h: Awaited<ReturnType<typeof open>>) => {
    const prepared = await prepare(h, 'q');
    mint.rotateSatKeyset();
    await h.learnKeysets();
    mint.mintRejections.push(outputsPending, outputsPending);
    const error = await h.coco.ops.mint.execute(prepared.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MintOperationError);
    const executing = await h.coco.ops.mint.get(prepared.id);
    if (executing?.state !== 'executing') throw new Error('Expected executing operation');
    expect(keysetIds(executing)).toEqual([mint.keysetId()]);
    return executing;
  };
  const restart = async (h: BatchMintHarness) => {
    await h.dispose();
    harnesses.splice(harnesses.indexOf(h), 1);
    return open(h.repo);
  };

  it('never replans a possibly submitted operation, even on a keyset rotated after it', async () => {
    const h = await setup();
    const executing = await executeInconclusively(h);
    const replacementKeyset = mint.keysetId();
    const replacementCounter = await counter(h, replacementKeyset);
    mint.rotateSatKeyset();
    await h.learnKeysets();
    const start = mint.requests.length;

    // Startup recovery, then an explicit one.
    const restarted = await restart(h);
    expect((await restarted.coco.ops.mint.refresh(executing.id)).state).toBe('executing');

    // cashu-ts refuses to replay on the inactive keyset; nothing new is allocated or submitted.
    expect(mintBodies(start)).toEqual([]);
    const after = await restarted.coco.ops.mint.get(executing.id);
    expect(after?.state === 'executing' && after.outputData).toEqual(executing.outputData);
    expect(await counter(restarted, replacementKeyset)).toBe(replacementCounter);
    expect(await counter(restarted, mint.keysetId())).toBeUndefined();
  });

  it('recovers the committed replacement request after a restart', async () => {
    const h = await setup();
    const executing = await executeInconclusively(h);
    const start = mint.requests.length;

    // Startup recovery replays the persisted request.
    const restarted = await restart(h);
    const recovered = (await restarted.coco.ops.mint.get(executing.id))!;

    expect(recovered.state).toBe('finalized');
    expect(paths(start)).toEqual(['/v1/mint/quote/bolt11/q', '/v1/mint/bolt11']);
    expect(mintBodies(start).map((outputs) => outputs.map(({ B_ }) => B_))).toEqual([
      blinded(executing),
    ]);
    expect(blinded(recovered)).toEqual(blinded(executing));
    expect(await readyTotal(restarted)).toBe(8);
  });

  it('allocates and claims once when two Coco Sessions execute the replanned operation together', async () => {
    const first = await setup();
    const second = await open(first.repo);
    const prepared = await prepare(first, 'q');
    mint.rotateSatKeyset();
    await first.learnKeysets();
    const start = mint.requests.length;

    const results = await Promise.allSettled([
      first.coco.ops.mint.execute(prepared.id),
      second.coco.ops.mint.execute(prepared.id),
    ]);

    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    const final = await first.coco.ops.mint.get(prepared.id);
    expect(final?.state).toBe('finalized');
    expect(keysetIds(final!)).toEqual([mint.keysetId()]);
    // Every request carried the one committed replacement; it was allocated once.
    const submitted = mintBodies(start).map((outputs) => outputs.map(({ B_ }) => B_));
    expect(submitted.length).toBeGreaterThan(0);
    for (const outputs of submitted) expect(outputs).toEqual(blinded(final!));
    expect(await counter(first, mint.keysetId())).toBe(blinded(final!).length);
    expect(await readyTotal(first)).toBe(8);
  });
});
