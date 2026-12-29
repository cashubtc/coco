import { Amount, OutputData } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import {
  MintOperationPersistenceError,
  MintQuoteValidationError,
  getMintQuoteAvailableAmount,
  type ExecutingMintOperation,
  type MintQuoteRef,
} from '../../index.ts';
import type { Repositories, RepositoryTransactionScope } from '../../repositories/index.ts';
import { RepositoryTransactionConflictError } from '../../repositories/RepositoryTransactionError.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';
import { mintSwapFixtures } from '../fixtures/MintSwap.ts';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';
import { overrideTransactions } from '../overrideTransactions.ts';

const mintUrl = 'https://batch-mint.test';
const bolt11 = { mintUrl, method: 'bolt11', quoteId: 'invoice' } as const;
const offer = { mintUrl, method: 'bolt12', quoteId: 'offer' } as const;
const pubkey = ownedKey.publicKeyHex;

// Exercise the API with a real session, including startup recovery. Only HTTP and adapter
// boundaries are controlled. SQLite reopens the same file with a new connection on each restart.
describe.each(['memory', 'sqlite'] as const)('Standalone Mint claims (%s)', (adapter) => {
  let h: BatchMintHarness;
  let mint: FakeBatchMint;
  let store: Repositories;
  let seed: Uint8Array;
  let seedUnavailable = false;
  let directory: string | undefined;
  let database: Database | undefined;
  let derivations: number;
  let afterWork: ((scope: RepositoryTransactionScope) => Promise<void>) | undefined;
  let beforeNext: (() => Promise<void>) | undefined;

  async function start(autoClaimMintQuotes = false) {
    if (directory) {
      database = new Database(join(directory, 'wallet.sqlite'));
      store = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
    }
    const repo = overrideTransactions(store, async (work) => {
      const before = beforeNext;
      beforeNext = undefined;
      await before?.();
      return store.withTransaction(async (scope) => {
        const result = await work(scope);
        await afterWork?.(scope);
        return result;
      });
    });
    h = await createBatchMintHarness({
      mint,
      repo,
      seedGetter: async () => {
        if (seedUnavailable) throw new Error('Seed provider unavailable');
        return seed;
      },
      outputDataCreator: makeOutputDataCreator({
        createSingleDeterministicData: OutputData.createSingleDeterministicData,
        createDeterministicData(...args) {
          derivations++;
          return OutputData.createDeterministicData(...args);
        },
      }),
      processors: { mintOperationProcessor: { autoClaimMintQuotes, processIntervalMs: 1 } },
    });
  }

  async function stop() {
    await h.dispose();
    database?.close();
    database = undefined;
  }

  async function restart(autoClaimMintQuotes = false) {
    await stop();
    await start(autoClaimMintQuotes);
    await h.coco.waitForMintOperationProcessor();
  }

  beforeEach(async () => {
    derivations = 0;
    seed = crypto.getRandomValues(new Uint8Array(64));
    if (adapter === 'sqlite') directory = mkdtempSync(join(tmpdir(), 'coco-mint-claim-'));
    else store = new MemoryRepositories();
    mint = new FakeBatchMint(mintUrl);
    mint.install();
    await start();
  });

  afterEach(async () => {
    afterWork = undefined;
    beforeNext = undefined;
    seedUnavailable = false;
    await stop();
    mint.uninstall();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const invoice = (amountPaid = 10) =>
    h.quote({ quote: bolt11.quoteId, method: 'bolt11', amount: 10, amountPaid, pubkey });
  const posts = () => mint.requests.filter(({ path }) => /^\/v1\/mint\/\w+$/.test(path));
  const counter = async () =>
    (await store.counterRepository.getCounter(mintUrl, mint.keysetId()))?.counter ?? 0;
  const balance = async () =>
    (await h.coco.wallet.balances.byMint({ units: ['sat'] }))[mintUrl]?.total.toNumber() ?? 0;

  async function expectNoAdmission(quote: MintQuoteRef) {
    expect(await h.coco.ops.mint.listByQuote(quote)).toEqual([]);
    expect(await h.coco.history.getPaginatedHistory()).toEqual([]);
    expect(await counter()).toBe(0);
    expect(posts()).toEqual([]);
    expect(h.eventNames()).toEqual([]);
  }

  async function expectPersistenceError(execution: Promise<unknown>) {
    const error = await execution.catch((cause: unknown) => cause);
    if (!(error instanceof MintOperationPersistenceError)) {
      throw new Error('Expected a storage error with the admitted ID', { cause: error });
    }
    expect(error.message).toContain(error.operationId);
    return error;
  }

  /** Intercept a real admission transaction after allocation and insertion, before commit. */
  function onAdmission(
    inspect: (
      op: ExecutingMintOperation,
      scope: RepositoryTransactionScope,
    ) => void | Promise<void>,
  ) {
    afterWork = async (scope) => {
      const [op] = await scope.mintOperationRepository.getByState('executing');
      if (op?.state === 'executing') {
        afterWork = undefined;
        await inspect(op, scope);
      }
    };
  }

  it('rejects unpaid, partial, already claimed and wrong-method BOLT11 requests', async () => {
    const remote = await invoice(0);
    await expect(h.coco.ops.mint.execute({ quote: bolt11 })).rejects.toBeInstanceOf(
      MintQuoteValidationError,
    );
    remote.amountPaid = 10;
    remote.expiry = 1;
    const paid = await h.coco.quotes.mint.refresh(bolt11);
    for (const amount of [0, 5, 11]) {
      await expect(h.coco.ops.mint.execute({ quote: paid, amount })).rejects.toBeInstanceOf(
        MintQuoteValidationError,
      );
    }
    await expect(
      h.coco.ops.mint.execute({ quote: { ...bolt11, method: 'onchain' } }),
    ).rejects.toThrow();
    await expect(
      // @ts-expect-error There is no application idempotency key for a new claim.
      h.coco.ops.mint.execute({ quote: paid, operationId: 'caller-id' }),
    ).rejects.toThrow('generated by Coco');
    await expectNoAdmission(bolt11);
    expect(derivations).toBe(0);

    const claimed = await h.coco.ops.mint.execute({
      quote: { ...bolt11, mintUrl: mintUrl + '/' },
      amount: '10',
    });
    expect(claimed).toMatchObject({
      state: 'finalized',
      mintUrl,
      expiry: 1,
      amount: Amount.from(10),
    });
    expect(await h.coco.ops.mint.get(claimed.id)).toEqual(claimed);
    await expect(h.coco.ops.mint.execute({ quote: paid })).rejects.toThrow('not claimable');
    expect(derivations).toBe(1);
    expect(posts()).toHaveLength(1);
    expect(h.eventNames()).toEqual(['mint-op:executing', 'mint-op:finalized']);
    expect(await balance()).toBe(10);
  });

  it.each(['bolt12', 'onchain'] as const)(
    'observes %s before admission and claims only available value, even after expiry',
    async (method) => {
      const quote = { mintUrl, method, quoteId: 'reusable' };
      const remote = await h.quote({
        quote: quote.quoteId,
        method,
        pubkey,
        amountPaid: 0,
        ...(method === 'bolt12' ? { amount: 30 } : {}),
      });
      await expect(h.coco.ops.mint.execute({ quote })).rejects.toThrow('not claimable');
      remote.amountPaid = 30;
      remote.amountIssued = 8;
      remote.expiry = 1;
      await expect(h.coco.ops.mint.execute({ quote, amount: 23 })).rejects.toThrow('not claimable');
      await expect(h.coco.ops.mint.execute({ quote, amount: 0 })).rejects.toThrow('not claimable');
      await expectNoAdmission(quote);
      expect(derivations).toBe(0);
      expect(await h.coco.quotes.mint.get(quote)).toMatchObject({
        amountPaid: Amount.from(30),
        amountIssued: Amount.from(8),
      });
      remote.amountPaid += 4;
      const order: string[] = [];
      h.coco.on('mint-quote:updated', () => {
        order.push('quote');
      });
      h.coco.on('mint-op:executing', () => {
        order.push('executing');
      });
      mint.onMintReceived = () => {
        order.push('submit');
      };
      const start = mint.requests.length;
      const claim = await h.coco.ops.mint.execute({ quote, amount: 10n });
      expect(order).toEqual(['quote', 'executing', 'submit']);
      expect(mint.requests.slice(start).map((r) => r.path)).toEqual([
        `/v1/mint/quote/${method}/reusable`,
        `/v1/mint/${method}`,
      ]);
      expect(claim).toMatchObject({ state: 'finalized', amount: Amount.from(10), pubkey });
      const remaining = await h.coco.ops.mint.execute({ quote });
      expect(remaining).toMatchObject({ state: 'finalized', amount: Amount.from(16) });
      expect(await balance()).toBe(26);
      expect(remote.amountIssued).toBe(34);
    },
  );

  for (const method of ['bolt12', 'onchain'] as const) {
    it.each(['same timestamp', 'unversioned regression'] as const)(
      `rejects contradictory ${method} accounting before admission (%s)`,
      async (conflict) => {
        const quote = { mintUrl, method, quoteId: 'reusable' };
        const remote = await h.quote({
          quote: quote.quoteId,
          method,
          pubkey,
          amountPaid: 10,
          updatedAt: conflict === 'same timestamp' ? 1_700_000_000 : undefined,
        });
        if (conflict === 'same timestamp') remote.amountIssued = 10;
        else remote.amountPaid = 0;

        // Ordinary refresh keeps the last accepted balance. It cannot authorize this claim.
        expect(await h.coco.quotes.mint.refresh(quote)).toMatchObject({
          amountPaid: Amount.from(10),
          amountIssued: Amount.zero(),
        });
        await expect(h.coco.ops.mint.execute({ quote })).rejects.toBeInstanceOf(
          MintQuoteValidationError,
        );
        expect(await h.coco.quotes.mint.get(quote)).toMatchObject({
          amountPaid: Amount.from(10),
          amountIssued: Amount.zero(),
        });
        await expectNoAdmission(quote);
        expect(derivations).toBe(0);

        remote.amountPaid = 14;
        remote.amountIssued = 10;
        remote.updatedAt = 1_700_000_001;
        const later = await h.coco.ops.mint.execute({ quote });
        expect(later).toMatchObject({ state: 'finalized', amount: Amount.from(4) });
        expect(await balance()).toBe(4);
        expect(posts()).toHaveLength(1);
      },
    );
  }

  it('detects an accounting conflict with an observation committed during the quote check', async () => {
    const remote = await h.quote({
      quote: 'offer',
      method: 'bolt12',
      pubkey,
      amountPaid: 0,
      updatedAt: 1,
    });
    remote.updatedAt = 2;
    remote.amountPaid = 10;
    remote.amountIssued = 10;
    mint.onQuoteChecked = async () => {
      mint.onQuoteChecked = undefined;
      remote.amountIssued = 0;
      await h.coco.quotes.mint.refresh(offer);
      remote.amountIssued = 10;
    };
    await expect(h.coco.ops.mint.execute({ quote: offer })).rejects.toThrow(
      'conflicting accounting',
    );
    expect(await h.coco.quotes.mint.get(offer)).toMatchObject({
      amountPaid: Amount.from(10),
      amountIssued: Amount.zero(),
      remoteUpdatedAt: 2,
    });
    await expectNoAdmission(offer);
  });

  it('never admits a mismatched reusable quote response or replaces the canonical request', async () => {
    const remote = await h.quote({ quote: 'offer', method: 'bolt12', amountPaid: 10, pubkey });
    const original = await h.coco.quotes.mint.get(offer);
    remote.request = 'another offer';
    remote.amountPaid = 20;
    await expect(h.coco.ops.mint.execute({ quote: offer })).rejects.toThrow('identity');
    expect(await h.coco.quotes.mint.get(offer)).toEqual(original);
    await expectNoAdmission(offer);
  });

  it('rolls back a failed admission and keeps its earlier payment observation', async () => {
    const remote = await h.quote({ quote: 'offer', method: 'bolt12', amountPaid: 0, pubkey });
    remote.amountPaid = 10;
    const counters: number[] = [];
    h.coco.on('counter:updated', ({ counter }) => {
      counters.push(counter);
    });
    onAdmission(() => {
      throw new Error('insertion rolled back');
    });
    await expect(h.coco.ops.mint.execute({ quote: offer })).rejects.toThrow(
      'insertion rolled back',
    );
    await expectNoAdmission(offer);
    expect(counters).toEqual([]);
    expect((await h.coco.quotes.mint.get(offer))?.amountPaid.toNumber()).toBe(10);
    const claimed = await h.coco.ops.mint.execute({ quote: offer });
    expect(claimed.state).toBe('finalized');
    expect(counters).toEqual([claimed.outputData.keep.length]);
  });

  it('retries local admission with the same ID, time and outputs, publishing and submitting once', async () => {
    await h.quote({ quote: 'offer', method: 'bolt12', amountPaid: 10, pubkey });
    const attempts: ExecutingMintOperation[] = [];
    const counters: number[] = [];
    h.coco.on('counter:updated', ({ counter }) => {
      counters.push(counter);
    });
    onAdmission((op) => {
      attempts.push(op);
      onAdmission((retried) => {
        attempts.push(retried);
      });
      throw new RepositoryTransactionConflictError('retry admission');
    });
    const start = mint.requests.length;
    const claimed = await h.coco.ops.mint.execute({ quote: offer });
    expect(mint.requests.slice(start).map((r) => r.path)).toEqual([
      '/v1/mint/quote/bolt12/offer',
      '/v1/mint/bolt12',
    ]);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(claimed.id).toBe(attempts[0]!.id);
    expect(derivations).toBe(2);
    expect(counters).toEqual([claimed.outputData.keep.length]);
    expect(await counter()).toBe(claimed.outputData.keep.length);
    expect(h.eventNames()).toEqual(['mint-op:executing', 'mint-op:finalized']);
    expect(posts()).toHaveLength(1);
    expect(await balance()).toBe(10);
  });

  it.each(['trust', 'key', 'keyset', 'limit', 'payment', 'swap', 'reserved ID', 'id'] as const)(
    'rechecks %s in the admission transaction after a competing commit',
    async (condition) => {
      await invoice();
      onAdmission((op) => {
        beforeNext = async () => {
          switch (condition) {
            case 'trust':
              return store.mintRepository.setMintTrusted(mintUrl, false);
            case 'key':
              return store.keyRingRepository.deletePersistedKeyPair(pubkey, 'nut20_mint_quote');
            case 'keyset': {
              const keys = await store.keysetRepository.getKeysetById(mintUrl, mint.keysetId());
              return store.keysetRepository.updateKeyset({ ...keys!, active: false });
            }
            case 'limit': {
              const stored = await store.mintRepository.getMintByUrl(mintUrl);
              const capability = stored.mintInfo.nuts[4].methods.find(
                (m) => m.method === 'bolt11' && m.unit === 'sat',
              )!;
              capability.max_amount = Amount.from(9);
              return store.mintRepository.updateMint(stored);
            }
            case 'payment': {
              const quote = (await h.coco.quotes.mint.get(bolt11))!;
              return store.mintQuoteRepository.upsertMintQuote({
                ...quote,
                amountIssued: quote.amountPaid,
              });
            }
            case 'swap':
              return store.mintSwap.operationRepository.create({
                ...mintSwapFixtures().preparing,
                destinationMintUrl: mintUrl,
                destinationQuote: bolt11,
              });
            case 'reserved ID':
              return store.mintSwap.operationRepository.create({
                ...mintSwapFixtures().preparing,
                destinationOperationId: op.id,
              });
            case 'id':
              return store.mintOperationRepository.create({
                id: op.id,
                state: 'init',
                mintUrl,
                quoteId: 'unrelated',
                method: 'bolt11',
                methodData: {},
                amount: Amount.from(1),
                unit: 'sat',
                createdAt: 1000,
                updatedAt: 1000,
              });
          }
        };
        throw new RepositoryTransactionConflictError('competing commit');
      });
      const expected = {
        trust: 'is not trusted',
        key: 'Missing NUT-20 mint quote key',
        keyset: 'changed after preflight',
        limit: 'outside NUT-04 limits',
        payment: 'not claimable',
        swap: 'coordinated by Mint Swap',
        'reserved ID': 'already in use',
        id: 'already in use',
      };
      await expect(h.coco.ops.mint.execute({ quote: bolt11 })).rejects.toThrow(expected[condition]);
      expect(derivations).toBe(1);
      await expectNoAdmission(bolt11);
    },
  );

  it('lets exactly one of two concurrent BOLT11 claims admit the shared quote', async () => {
    await invoice();
    await h.quote({ quote: 'other', method: 'bolt11', amount: 5, amountPaid: 5 });
    const results = await Promise.allSettled([
      h.coco.ops.mint.execute({ quote: bolt11 }),
      h.coco.ops.mint.batch.execute({
        mintUrl,
        method: 'bolt11',
        members: [{ quoteId: 'invoice' }, { quoteId: 'other' }],
      }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(derivations).toBe(1);
    expect(posts().length + mint.batchRequests.length).toBe(1);
    expect(mint.quotes.get('invoice')!.amountIssued).toBe(10);
    expect(await balance()).toBe(results[0].status === 'fulfilled' ? 10 : 15);
  });

  it('admits only what fits beside an executing batch and counts each finalized share once', async () => {
    for (const quote of ['offer', 'other'])
      await h.quote({ quote, method: 'bolt12', amountPaid: 10, pubkey });
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mint.onBatchReceived = async () => {
      received.resolve();
      await release.promise;
    };
    const batch = h.coco.ops.mint.batch.execute({
      mintUrl,
      method: 'bolt12',
      members: [{ quoteId: 'offer', amount: 6 }, { quoteId: 'other' }],
    });
    try {
      await received.promise;
      await expect(h.coco.ops.mint.execute({ quote: offer, amount: 5 })).rejects.toThrow(
        'not claimable',
      );
      const claim = await h.coco.ops.mint.execute({ quote: offer });
      expect(claim).toMatchObject({ state: 'finalized', amount: Amount.from(4) });
      expect(await balance()).toBe(4);
    } finally {
      release.resolve();
    }
    expect((await batch).state).toBe('finalized');
    expect(await balance()).toBe(20);
    const remote = mint.quotes.get('offer')!;
    remote.amountPaid += 3;
    remote.amountIssued = 4; // Lagging accounting still leaves only the new payment available.
    const next = await h.coco.ops.mint.execute({ quote: offer });
    expect(next.amount.toNumber()).toBe(3);
    expect(await balance()).toBe(23);
  });

  it('holds the ID lock across publication and submission and never signs a listener edit', async () => {
    await invoice();
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mint.onMintReceived = async () => {
      received.resolve();
      await release.promise;
    };
    let locked = false;
    h.coco.once('mint-op:executing', ({ operation, operationId }) => {
      locked = h.coco.ops.mint.diagnostics.isLocked(operationId);
      if (operation.state === 'executing') operation.outputData.keep.length = 0;
    });
    const initial = h.coco.ops.mint.execute({ quote: bolt11 });
    try {
      await received.promise;
      const [op] = await h.coco.ops.mint.listInFlight();
      if (op?.state !== 'executing') throw new Error('Expected committed Mint request');
      expect(locked).toBe(true);
      expect(h.coco.ops.mint.diagnostics.isLocked(op.id)).toBe(true);
      expect(await counter()).toBe(op.outputData.keep.length);
      expect(await balance()).toBe(0);
      expect(await h.coco.history.getPaginatedHistory()).toMatchObject([
        { operationId: op.id, state: 'executing' },
      ]);
      await h.coco.ops.mint.recovery.run();
      await expect(h.coco.ops.mint.execute({ quote: bolt11 })).rejects.toThrow('not claimable');
      expect(posts()).toHaveLength(1);
      expect(posts()[0]!.body).toMatchObject({
        quote: op.quoteId,
        outputs: op.outputData.keep.map(({ blindedMessage: { B_, id } }) => ({ B_, id })),
      });
    } finally {
      release.resolve();
    }
    const result = await initial;
    expect(result.state).toBe('finalized');
    expect(h.coco.ops.mint.diagnostics.isLocked(result.id)).toBe(false);
    expect(await balance()).toBe(10);
  });

  it.each(['seed', 'metadata'] as const)(
    'returns the saved request when wallet setup fails after admission (%s)',
    async (failure) => {
      await invoice();
      if (failure === 'seed') {
        h.coco.once('mint-op:executing', () => {
          seedUnavailable = true;
        });
      } else {
        onAdmission(async (_, tx) => {
          const current = await tx.mintRepository.getMintByUrl(mintUrl);
          await tx.mintRepository.updateMint({ ...current, updatedAt: 0 });
        });
        // A keyset error from metadata lookup cannot establish an issuance rejection.
        mint.infoRejection = { code: 12002 };
      }

      const saved = await h.coco.ops.mint.execute({ quote: bolt11 });
      expect(saved.state).toBe('executing');
      expect(saved.error).not.toContain('Seed provider unavailable');
      expect(await h.coco.ops.mint.get(saved.id)).toEqual(saved);
      expect(h.eventNames()).toEqual(['mint-op:executing']);
      expect(posts()).toHaveLength(0);
      expect(await balance()).toBe(0);

      seedUnavailable = false;
      mint.infoRejection = undefined;
      const recovered = await h.coco.ops.mint.refresh(saved.id);
      expect(recovered).toMatchObject({
        id: saved.id,
        state: 'finalized',
        outputData: saved.outputData,
      });
      expect(await balance()).toBe(10);
      expect(posts()).toHaveLength(1);
    },
  );

  it('recovers the exact request after storage goes offline between admission and submission', async () => {
    await invoice();
    const cause = new Error('storage offline');
    const read = store.mintRepository.findMintByUrl.bind(store.mintRepository);
    h.coco.once('mint-op:executing', () => {
      store.mintRepository.findMintByUrl = async () => {
        throw cause;
      };
    });

    const error = await expectPersistenceError(h.coco.ops.mint.execute({ quote: bolt11 })).finally(
      () => {
        store.mintRepository.findMintByUrl = read;
      },
    );
    expect(error.cause).toBe(cause);
    const saved = await h.coco.ops.mint.get(error.operationId);
    if (saved?.state !== 'executing') throw new Error('Expected interrupted Mint request');
    expect(h.coco.ops.mint.diagnostics.isLocked(saved.id)).toBe(false);
    expect(posts()).toHaveLength(0);
    expect(await counter()).toBe(saved.outputData.keep.length);
    await restart();

    expect(await h.coco.ops.mint.refresh(saved.id)).toMatchObject({
      id: saved.id,
      state: 'finalized',
      outputData: saved.outputData,
    });
    expect(posts()[0]!.body).toMatchObject({
      quote: saved.quoteId,
      outputs: saved.outputData.keep.map(({ blindedMessage: { B_, id } }) => ({ B_, id })),
    });
    await restart();
    expect((await h.coco.ops.mint.finalize(saved.id)).state).toBe('finalized');
    expect(derivations).toBe(1);
    expect(posts()).toHaveLength(1);
    expect(await counter()).toBe(saved.outputData.keep.length);
    expect(await balance()).toBe(10);
    expect(await h.coco.ops.mint.listByQuote(bolt11)).toHaveLength(1);
  });

  it.each(['all', 'partial'] as const)(
    'publishes only new proofs when Wallet Restore overlaps issuance (%s)',
    async (overlap) => {
      await invoice();
      const saved: string[][] = [];
      h.coco.on('proofs:saved', ({ proofs }) => {
        saved.push(proofs.map((proof) => proof.secret));
      });
      mint.onMintIssued = async () => {
        mint.restoreBehavior = overlap;
        await h.coco.wallet.restore(mintUrl, { units: ['sat'] });
        if (overlap === 'all') {
          // Both outputs have already left the ready state by the time Mint settles.
          const send = await h.coco.ops.send.prepare({
            mintUrl,
            amount: 10,
            coverReceiverFees: false,
          });
          await h.coco.ops.send.execute(send.id);
        }
      };

      const claim = await h.coco.ops.mint.execute({ quote: bolt11 });
      expect(claim.state).toBe('finalized');
      expect(await h.coco.ops.mint.refresh(claim.id)).toEqual(claim);
      expect(h.eventNames()).toEqual(['mint-op:executing', 'mint-op:finalized']);
      expect(posts()).toHaveLength(1);
      expect(saved.map((secrets) => secrets.length)).toEqual(overlap === 'all' ? [2] : [1, 1]);
      expect(new Set(saved.flat()).size).toBe(2);
      const stored = await store.proofRepository.getProofsBySecrets(mintUrl, saved.flat());
      expect(stored.map((proof) => proof.state)).toEqual(
        overlap === 'all' ? ['inflight', 'inflight'] : ['ready', 'ready'],
      );
      expect(await balance()).toBe(overlap === 'all' ? 0 : 10);
    },
  );

  function failSettlementOnce() {
    const cause = new Error('settlement commit failed');
    afterWork = async (tx) => {
      if ((await tx.mintOperationRepository.getByState('finalized')).length) {
        afterWork = undefined;
        throw cause;
      }
    };
    return cause;
  }

  it.each(['settlement rollback', 'saved proof read failure'] as const)(
    'recovers prepared-ID execution immediately after a one-time %s',
    async (failure) => {
      await h.quote({ quote: bolt11.quoteId, method: 'bolt11', amount: 10, amountPaid: 10 });
      const prepared = await h.coco.ops.mint.prepare({ quote: bolt11, amount: 10 });
      if (failure === 'settlement rollback') {
        failSettlementOnce();
      } else {
        // An already issued prepared request first looks for saved proofs before Restore.
        const issued = await fetch(`${mintUrl}/v1/mint/bolt11`, {
          method: 'POST',
          body: JSON.stringify({
            quote: bolt11.quoteId,
            outputs: prepared.outputData.keep.map((output) => output.blindedMessage),
          }),
        });
        expect(issued.status).toBe(200);
        await h.coco.quotes.mint.refresh(bolt11);
        const read = store.proofRepository.getProofBySecret.bind(store.proofRepository);
        store.proofRepository.getProofBySecret = async () => {
          store.proofRepository.getProofBySecret = read;
          throw new Error('proof read failed');
        };
      }

      const settled = await h.coco.ops.mint.execute(prepared.id);
      expect(settled).toMatchObject({
        id: prepared.id,
        state: 'finalized',
        outputData: prepared.outputData,
      });
      expect(await h.coco.ops.mint.get(prepared.id)).toEqual(settled);
      expect(posts()).toHaveLength(1);
      expect(mint.requests.filter((r) => r.path === '/v1/restore')).toHaveLength(1);
      expect(h.eventNames()).toEqual(['mint-op:pending', 'mint-op:executing', 'mint-op:finalized']);
      expect(await balance()).toBe(10);
    },
  );

  it('rolls back settlement, reports its ID and recovers signed outputs without resubmitting', async () => {
    await invoice();
    const cause = failSettlementOnce();
    const error = await expectPersistenceError(h.coco.ops.mint.execute({ quote: bolt11 }));
    expect(error.cause).toBe(cause);
    expect((await h.coco.ops.mint.get(error.operationId))?.state).toBe('executing');
    expect(h.eventNames()).toEqual(['mint-op:executing']);
    expect(await balance()).toBe(0);
    expect(mint.signed.size).toBe(2);
    expect(mint.requests.some((r) => r.path === '/v1/restore')).toBe(false);

    await restart();
    const recovered = await h.coco.ops.mint.refresh(error.operationId);
    expect(recovered.state).toBe('finalized');
    expect(await h.coco.ops.mint.finalize(error.operationId)).toEqual(recovered);
    expect(await balance()).toBe(10);
    expect(posts()).toHaveLength(1);
    expect(mint.requests.filter((r) => r.path === '/v1/restore')).toHaveLength(1);
    expect(await counter()).toBe(2);
  });

  it.each(['issuance', '12002'] as const)(
    'settles %s when storage reorders output object keys but preserves array order',
    async (response) => {
      await invoice();
      if (response === '12002') mint.rotateSatKeyset();
      // Simulate an adapter that canonicalizes JSON object keys on insert.
      onAdmission(async (operation, tx) => {
        const outputData: typeof operation.outputData = JSON.parse(
          JSON.stringify(operation.outputData),
          (_, value) =>
            value && typeof value === 'object' && !Array.isArray(value)
              ? Object.fromEntries(
                  Object.keys(value)
                    .sort()
                    .map((key) => [key, value[key]]),
                )
              : value,
        );
        await tx.mintOperationRepository.update({ ...operation, outputData });
      });
      const claim = await h.coco.ops.mint.execute({ quote: bolt11 });
      expect(claim.state).toBe(response === 'issuance' ? 'finalized' : 'failed');
      expect(await h.coco.ops.mint.refresh(claim.id)).toEqual(claim);
      expect(posts()).toHaveLength(1);
      if (response === '12002') {
        expect(claim.terminalFailure?.code).toBe('12002');
        expect(await balance()).toBe(0);
        const replacement = await h.coco.ops.mint.execute({ quote: bolt11 });
        expect(replacement.id).not.toBe(claim.id);
        expect(replacement.state).toBe('finalized');
      }
      expect(await balance()).toBe(10);
    },
  );

  it.each([
    ['issuance', 'output order'],
    ['12002', 'output order'],
    ['issuance', 'blinding factor'],
    ['12002', 'blinding factor'],
  ] as const)(
    'does not apply an initial %s response to a different persisted request (%s)',
    async (response, change) => {
      await invoice();
      if (response === '12002') mint.mintRejections.push({ code: 12002 });
      mint.onMintReceived = async () => {
        const [operation] = await h.coco.ops.mint.listInFlight();
        if (operation?.state !== 'executing') throw new Error('Missing admitted operation');
        const outputs = operation.outputData.keep;
        if (change === 'output order') outputs.reverse();
        else outputs[0]!.blindingFactor = outputs[1]!.blindingFactor;
        await store.mintOperationRepository.update(operation);
      };
      const error = await expectPersistenceError(h.coco.ops.mint.execute({ quote: bolt11 }));
      expect(error.cause).toBeInstanceOf(Error);
      expect((error.cause as Error).message).toContain('does not match persisted request');
      expect((await h.coco.ops.mint.get(error.operationId))?.state).toBe('executing');
      expect(h.eventNames()).toEqual(['mint-op:executing']);
      expect(await balance()).toBe(0);
      expect(posts()).toHaveLength(1);
    },
  );

  it('keeps a remotely issued amount reserved until local settlement', async () => {
    const remote = await h.quote({ quote: 'offer', method: 'bolt12', amountPaid: 10, pubkey });
    mint.onMintIssued = () => {
      throw new TypeError('response lost');
    };
    const claim = await h.coco.ops.mint.execute({ quote: offer });
    expect(claim.state).toBe('executing');
    mint.onMintIssued = undefined;
    remote.amountPaid += 4;
    mint.restoreBehavior = 'unavailable';
    const unresolved = await h.coco.ops.mint.refresh(claim.id);
    expect(unresolved).toMatchObject({ state: 'executing', outputData: claim.outputData });
    await expect(h.coco.ops.mint.execute({ quote: offer, amount: 4 })).rejects.toThrow(
      'not claimable',
    );
    expect(await h.coco.quotes.mint.get(offer)).toMatchObject({
      amountPaid: Amount.from(14),
      amountIssued: Amount.from(10),
    });
    expect(await balance()).toBe(0);
    expect(posts()).toHaveLength(1);

    mint.restoreBehavior = 'all';
    expect((await h.coco.ops.mint.refresh(claim.id)).state).toBe('finalized');
    const next = await h.coco.ops.mint.execute({ quote: offer });
    expect(next).toMatchObject({ state: 'finalized', amount: Amount.from(4) });
    expect(await balance()).toBe(14);
    expect(posts()).toHaveLength(2);
    expect(derivations).toBe(2);
  });

  it.each(['lost', 'malformed'] as const)(
    'returns the admitted ID after a %s response and uses already saved proofs first',
    async (response) => {
      await h.quote({ quote: 'offer', method: 'bolt12', amountPaid: 10, pubkey });
      mint.onMintIssued = (result) => {
        if (response === 'lost') throw new TypeError('connection reset');
        result.signatures.pop();
      };
      const claim = await h.coco.ops.mint.execute({ quote: offer });
      expect(claim.state).toBe('executing');
      expect(await h.coco.ops.mint.get(claim.id)).toEqual(claim);
      expect(posts()).toHaveLength(1);
      expect(await balance()).toBe(0);
      expect(h.eventNames()).toEqual(['mint-op:executing']);
      await h.coco.wallet.restore(mintUrl);
      expect(await balance()).toBe(10);
      const before = mint.requests.length;
      const recovered = await h.coco.ops.mint.refresh(claim.id);
      expect(recovered).toMatchObject({
        id: claim.id,
        state: 'finalized',
        outputData: claim.outputData,
      });
      await h.coco.ops.mint.recovery.run();
      expect(mint.requests).toHaveLength(before);
      expect(h.eventNames()).toEqual(['mint-op:executing', 'mint-op:finalized']);
      expect(await balance()).toBe(10);
    },
  );

  it('treats a new call as another claim after losing a finalized 10-of-30 result', async () => {
    const remote = await h.quote({ quote: 'offer', method: 'bolt12', amountPaid: 30, pubkey });
    await h.coco.ops.mint.execute({ quote: offer, amount: 10 }); // The application lost the result.
    await restart();
    const claims = await h.coco.ops.mint.listByQuote(offer);
    expect(claims).toHaveLength(1);
    const first = await h.coco.ops.mint.refresh(claims[0]!.id);
    expect(first).toMatchObject({ state: 'finalized', amount: Amount.from(10) });
    expect(posts()).toHaveLength(1);
    const available = async () =>
      getMintQuoteAvailableAmount(await h.coco.quotes.mint.refresh(offer)).toNumber();
    expect(await available()).toBe(20);
    await expect(h.coco.ops.mint.execute({ quote: offer, amount: 21 })).rejects.toThrow(
      'not claimable',
    );
    const second = await h.coco.ops.mint.execute({ quote: offer, amount: 10 });
    expect(second.id).not.toBe(first.id);
    expect(second.state).toBe('finalized');
    expect(await available()).toBe(10);

    remote.amountPaid += 7;
    const final = await h.coco.ops.mint.execute({ quote: offer });
    expect(final).toMatchObject({ state: 'finalized', amount: Amount.from(17) });
    expect(await available()).toBe(0);
    expect(await balance()).toBe(37);
    expect(await h.coco.ops.mint.listByQuote(offer)).toHaveLength(3);
    expect(posts()).toHaveLength(3);
  });

  it('automatically admits a new claim directly as executing', async () => {
    const remote = await invoice(0);
    await restart(true);
    remote.amountPaid = 10;
    await h.coco.quotes.mint.refresh(bolt11);
    await h.coco.waitForMintOperationProcessor();
    expect(h.eventNames()).toEqual(['mint-op:executing', 'mint-op:finalized']);
    expect(await h.coco.ops.mint.listByQuote(bolt11)).toHaveLength(1);
    expect(derivations).toBe(1);
    expect(posts()).toHaveLength(1);
    expect(await balance()).toBe(10);
  });
});
