import { Amount } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { CoreProof } from '../../types.ts';
import { createBatchMintHarness, type BatchMintHarness } from '../fixtures/BatchMintHarness.ts';
import { proofY } from '../fixtures/BatchMintMint.ts';
import { pendingSend } from '../fixtures/SendOperation.ts';

// The in-process HTTP mint can lose a response after signing and records every request, including
// unexpected checks of other operations. Each session uses real coordinators and repositories.
describe.each(['memory', 'sqlite'] as const)('Send and Batch Mint recovery (%s)', (adapter) => {
  let h: BatchMintHarness;
  let database: Database | undefined;
  let mintUrl: string;

  beforeEach(async () => {
    database = adapter === 'sqlite' ? new Database(':memory:') : undefined;
    h = await createBatchMintHarness({
      repo: database
        ? new SqlStorageRepositories({ database: new SqliteDb({ database }) })
        : undefined,
    });
    mintUrl = h.mint.mintUrl;
    h.mint.requests.length = 0;
  });

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
    database?.close();
  });

  const paths = () => h.mint.requests.map(({ path }) => path);
  const proof = (secret: string, amount: number): CoreProof => ({
    id: h.mint.keysetId(),
    secret,
    amount: Amount.from(amount),
    C: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
    mintUrl,
    unit: 'sat',
    state: 'ready',
  });

  async function prepare(secret: string, forceSwap = false) {
    await h.repo.proofRepository.saveProofs(mintUrl, [proof(secret, 8)]);
    return h.coco.ops.send.prepare({ mintUrl, amount: 8, forceSwap });
  }

  it('ignores a stale init snapshot after another sweep released its reservation', async () => {
    const sends = h.repo.sendOperationRepository;
    const input = { ...proof('reserved', 8), usedByOperationId: 'legacy' };
    await sends.create({
      id: 'legacy',
      state: 'init',
      mintUrl,
      amount: input.amount,
      unit: 'sat',
      method: 'default',
      methodData: {},
      createdAt: 100,
      updatedAt: 100,
    });
    await h.repo.proofRepository.saveProofs(mintUrl, [input]);
    const snapshot = await sends.getByState('init');
    const released: string[] = [];
    h.coco.on('proofs:released', ({ secrets }) => {
      released.push(...secrets);
    });
    await h.coco.ops.send.recovery.run();

    // The overlapping sweep enumerated before the first transaction committed.
    const read = sends.getByState.bind(sends);
    sends.getByState = async (state) => (state === 'init' ? snapshot : read(state));
    await h.coco.ops.send.recovery.run();
    expect(await h.coco.ops.send.get('legacy')).toBeNull();
    expect(released).toEqual(['reserved']);
    expect(paths()).toEqual([]);
  });

  it('checks just the requested pending Send and sweeps only the remaining recipient', async () => {
    const { send } = h.coco.ops;
    const first = await prepare('first');
    expect((await send.refresh(first.id)).state).toBe('prepared');
    await send.execute(first);
    const second = await prepare('second');
    await send.execute(second);
    expect(paths()).toEqual([]);

    h.mint.restoredProofState = 'SPENT';
    expect((await send.refresh(first.id)).state).toBe('finalized');
    expect((await send.refresh(first.id)).state).toBe('finalized');
    expect((await send.get(second.id))?.state).toBe('pending');
    expect(paths()).toEqual(['/v1/checkstate']);
    const sweep = send.recovery.run();
    expect(send.recovery.inProgress()).toBe(true);
    await expect(send.recovery.run()).rejects.toThrow('Recovery is already in progress');
    await sweep;
    expect(send.recovery.inProgress()).toBe(false);
    expect((await send.get(second.id))?.state).toBe('finalized');
    expect(paths()).toEqual(['/v1/checkstate', '/v1/checkstate']);
  });

  it.each(['executing', 'rolling_back'] as const)(
    'retains an ambiguous %s Send and replays its exact request in isolation',
    async (state) => {
      const { send } = h.coco.ops;
      const unrelated = await prepare('unrelated');
      await send.execute(unrelated);
      const op = await prepare('input', state === 'executing');
      if (state === 'rolling_back') await send.execute(op);
      h.mint.restoredProofState = 'PENDING';
      h.mint.swapRejections.push({ code: 99999 });
      await expect(
        state === 'executing' ? send.execute(op, { memo: 'saved' }) : send.reclaim(op.id),
      ).rejects.toThrow();
      const request = h.mint.requests.find(({ path }) => path === '/v1/swap')!;
      const interrupted = await send.get(op.id);
      expect(interrupted?.state).toBe(state);
      h.mint.requests.length = 0;

      expect(await send.refresh(op.id)).toEqual(interrupted!);
      expect(paths()).toEqual(['/v1/checkstate']);
      expect(
        (await h.repo.proofRepository.getProofBySecret(mintUrl, 'input'))?.usedByOperationId,
      ).toBe(op.id);

      h.mint.restoredProofState = 'UNSPENT';
      h.mint.requests.length = 0;
      const recovered = await send.refresh(op.id);
      expect(paths()).toEqual(['/v1/checkstate', '/v1/swap']);
      expect(h.mint.requests[1]).toEqual(request);
      if (state === 'executing') {
        expect(recovered).toMatchObject({ state: 'pending', token: { memo: 'saved' } });
      } else {
        expect(recovered.state).toBe('rolled_back');
      }
      expect((await send.get(unrelated.id))?.state).toBe('pending');
    },
  );

  it('repairs interrupted swaps and reclaims before polling any waiting recipient', async () => {
    const { send } = h.coco.ops;
    const waiting = await prepare('waiting');
    await send.execute(waiting);
    const swap = await prepare('swap', true);
    const reclaim = await prepare('reclaim');
    await send.execute(reclaim);
    h.mint.swapRejections.push({ code: 99999 }, { code: 99999 });
    h.mint.restoredProofState = 'PENDING';
    await expect(send.execute(swap)).rejects.toThrow();
    await expect(send.reclaim(reclaim.id)).rejects.toThrow();
    const savedRequests = h.mint.requests.filter(({ path }) => path === '/v1/swap');
    h.mint.requests.length = 0;

    h.mint.restoredProofState = 'UNSPENT';
    await send.recovery.run();
    expect(paths()).toEqual([
      '/v1/checkstate',
      '/v1/swap',
      '/v1/checkstate',
      '/v1/swap',
      '/v1/checkstate',
      '/v1/checkstate',
    ]);
    expect(h.mint.requests.filter(({ path }) => path === '/v1/swap')).toEqual(
      expect.arrayContaining(savedRequests),
    );
    expect((await send.get(swap.id))?.state).toBe('pending');
    expect((await send.get(reclaim.id))?.state).toBe('rolled_back');
    expect((await send.get(waiting.id))?.state).toBe('pending');
  });

  it('does not replay a swap while execution or another refresh holds the lock', async () => {
    const { send } = h.coco.ops;
    const op = await prepare('locked', true);
    const fetch = globalThis.fetch;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).endsWith('/v1/swap')) {
        entered.resolve();
        await resume.promise;
      }
      return fetch(...args);
    }) as typeof fetch;
    h.mint.droppedSwapResponses = 1;
    const execution = send.execute(op);
    try {
      await entered.promise;
      expect(send.diagnostics.isLocked(op.id)).toBe(true);
      expect((await send.refresh(op.id)).state).toBe('executing');
    } finally {
      resume.resolve();
      globalThis.fetch = fetch;
    }
    await expect(execution).rejects.toThrow();
    const results = await Promise.all([send.refresh(op.id), send.refresh(op.id)]);
    expect(results.map(({ state }) => state)).toContain('pending');
    // Restore verifies its unblinded outputs before they can become a pending token.
    expect(paths()).toEqual(['/v1/swap', '/v1/checkstate', '/v1/restore', '/v1/checkstate']);
    expect(send.diagnostics.isLocked(op.id)).toBe(false);
  });

  async function seedLegacy(retainAll: boolean) {
    const id = 'legacy';
    const input: CoreProof = { ...proof('original', 3), state: 'spent', usedByOperationId: id };
    const outputs = [1, 2].map(
      (amount): CoreProof => ({
        ...proof(`output-${amount}`, amount),
        state: 'spent',
        createdByOperationId: id,
      }),
    );
    await h.repo.sendOperationRepository.create({
      ...pendingSend(id, [input], outputs),
      method: 'p2pk',
      methodData: { pubkey: input.C },
      revision: 0,
      token: undefined,
    });
    await h.repo.proofRepository.saveProofs(mintUrl, [
      input,
      ...outputs.slice(0, retainAll ? 2 : 1),
    ]);
    return id;
  }

  it.each(['disabled', 'enabled'])(
    'completes retained legacy spent outputs locally on restart (watcher %s)',
    async (watch) => {
      const id = await seedLegacy(true);
      await h.dispose();
      h = await createBatchMintHarness({
        repo: h.repo,
        mint: h.mint,
        watchers: { proofStateWatcher: { disabled: watch === 'disabled' } },
      });
      const recovered = await h.coco.ops.send.get(id);
      if (recovered?.state !== 'finalized') throw new Error('Expected finalized Send');
      expect(recovered.token).toBeUndefined();
      expect(
        (await h.repo.proofRepository.getProofBySecret(mintUrl, 'original'))?.usedByOperationId,
      ).toBeUndefined();
      expect(paths()).toEqual([]);
    },
  );

  it('checks the full legacy allocation when even one spent output is absent', async () => {
    const id = await seedLegacy(false);
    await h.coco.ops.send.recovery.run();
    expect((await h.coco.ops.send.get(id))?.state).toBe('pending');
    h.mint.restoredProofState = 'SPENT';
    expect((await h.coco.ops.send.refresh(id)).state).toBe('finalized');
    expect(paths()).toEqual(['/v1/checkstate', '/v1/checkstate']);
    for (const { body } of h.mint.requests) {
      expect(body).toEqual({
        Ys: expect.arrayContaining([proofY('output-1'), proofY('output-2')]),
      });
    }
    expect(await h.repo.proofRepository.getProofBySecret(mintUrl, 'output-2')).toBeNull();
  });

  async function issueBatch(prefix: string) {
    const members = [];
    for (const amount of [8, 2]) {
      const quoteId = `${prefix}-${amount}`;
      await h.quote({ quote: quoteId, method: 'bolt11', amount, amountPaid: amount });
      members.push({ quoteId });
    }
    return h.coco.ops.mint.batch.execute({ mintUrl, method: 'bolt11', members });
  }

  it('finalizes a batch from saved outputs without contacting the mint', async () => {
    h.mint.batchBehaviors.push('issue-then-drop');
    const lost = await issueBatch('saved');
    expect(lost.state).toBe('executing');
    await h.coco.wallet.restore(mintUrl);
    h.mint.requests.length = 0;
    expect((await h.coco.ops.mint.batch.refresh(lost.id)).state).toBe('finalized');
    expect(paths()).toEqual([]);
  });

  it('replays only the requested batch, retaining reservations until Restore resolves a lost issuance', async () => {
    const { batch } = h.coco.ops.mint;
    h.mint.batchBehaviors.push('network', 'issue-then-drop', 'server');
    const unrelated = await issueBatch('other');
    const lost = await issueBatch('lost');
    const original = h.mint.batchRequests[1]!;
    expect(lost.state).toBe('executing');
    h.mint.requests.length = 0;

    expect((await batch.refresh(lost.id)).state).toBe('executing');
    expect(paths()).toEqual(['/v1/mint/bolt11/batch']);
    await expect(
      h.coco.ops.mint.prepare({
        quote: { mintUrl, method: 'bolt11', quoteId: 'lost-8' },
        amount: 8,
      }),
    ).rejects.toThrow(`already claimed by Batch Mint Operation ${lost.id}`);

    h.mint.requests.length = 0;
    const recovered = await batch.refresh(lost.id);
    expect(recovered.state).toBe('finalized');
    expect(paths()).toEqual(['/v1/mint/bolt11/batch', '/v1/restore', '/v1/checkstate']);
    expect(h.mint.batchRequests.slice(2)).toEqual([original, original]);
    expect((await batch.get(unrelated.id))?.state).toBe('executing');
    h.mint.requests.length = 0;
    expect((await batch.refresh(lost.id)).state).toBe('finalized');
    await expect(batch.refresh('missing')).rejects.toThrow(
      'Batch Mint Operation missing not found',
    );
    expect(paths()).toEqual([]);
  });
});
