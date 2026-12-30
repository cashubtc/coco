import type { CocoConfig } from '../../Manager.ts';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Amount } from '@cashu/cashu-ts';
import { mintSwapFixture } from '../../../adapter-tests/src/internal/mintSwap/fixture.ts';
import { BatchMintAdmissionError } from '../../models/Error.ts';
import type { BatchMintOperation } from '../../operations/batchMint/BatchMintOperation.ts';
import { MintSwapChildOperationError } from '../../operations/mintSwap/MintSwapErrors.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { mintSwapFixtures } from '../fixtures/MintSwap.ts';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';

const batchFor = (
  mintUrl: string,
  quoteId: string,
  state: BatchMintOperation['state'],
): BatchMintOperation => {
  const base = {
    id: `batch-${state}`,
    mintUrl,
    method: 'bolt11' as const,
    unit: 'sat',
    members: [quoteId, 'other'].map((id, ordinal) => ({
      ordinal,
      quoteId: id,
      amount: Amount.from(8),
      request: `request-${id}`,
      pubkey: null,
    })),
    outputData: { keep: [], send: [] },
    createdAt: 1,
    updatedAt: 1,
  };
  return state === 'failed'
    ? { ...base, state, terminalFailure: { reason: 'rejected', observedAt: 2 } }
    : { ...base, state };
};

describe('Batch Mint and Mint Swap exclusivity', () => {
  it('rejects Mint Swap creation for a destination quote in an executing Batch Mint Operation', async () => {
    const repositories = new MemoryRepositories();
    const fixture = await mintSwapFixture(repositories);
    const { mintUrl, quoteId } = fixture.parent.destinationQuote;
    await repositories.batchMint.operationRepository.create(
      batchFor(mintUrl, quoteId, 'executing'),
    );

    await expect(fixture.create()).rejects.toThrow('child_conflict');
    expect(await repositories.mintSwap.operationRepository.getById(fixture.parent.id)).toBeNull();
  });

  it('keeps an upgraded Mint Swap destination reserved by its exact child', async () => {
    const repo = new MemoryRepositories();
    const fixture = await mintSwapFixture(repo);
    await fixture.create();
    await fixture.prepare();
    const { destinationQuote, destinationOperationId } = fixture.parent;
    expect(await repo.mintQuoteRepository.getMintQuoteReservation(destinationQuote)).toBe(
      destinationOperationId,
    );
    // Simulate an existing prepared child opened by the reservation migration.
    await repo.mintQuoteRepository.releaseMintQuote(destinationQuote, destinationOperationId);
    fixture.setSourceState('PENDING');
    await fixture.service().execute(fixture.parent.id);
    expect(await repo.mintQuoteRepository.getMintQuoteReservation(destinationQuote)).toBe(
      destinationOperationId,
    );
  });

  it('lets Mint Swap creation use a quote whose Batch Mint Operation failed', async () => {
    const repositories = new MemoryRepositories();
    const fixture = await mintSwapFixture(repositories);
    const { mintUrl, quoteId } = fixture.parent.destinationQuote;
    await repositories.batchMint.operationRepository.create(batchFor(mintUrl, quoteId, 'failed'));

    await fixture.create();
    expect(
      await repositories.mintSwap.operationRepository.getById(fixture.parent.id),
    ).not.toBeNull();
  });

  describe('batch admission', () => {
    let h: BatchMintHarness;

    beforeEach(async () => {
      h = await createBatchMintHarness();
      await h.quote({ quote: 'a', method: 'bolt11', amount: 10, amountPaid: 10 });
      await h.quote({ quote: 'b', method: 'bolt11', amount: 10, amountPaid: 10 });
    });

    async function openSession(
      processor: NonNullable<CocoConfig['processors']>['mintOperationProcessor'],
    ) {
      await h.dispose();
      h = await createBatchMintHarness({
        repo: h.repo,
        mint: h.mint,
        processors: { mintOperationProcessor: processor },
      });
    }

    afterEach(async () => {
      await h.dispose();
      h.uninstall();
    });

    it('rejects a quote coordinated by an active Mint Swap', async () => {
      const parent = mintSwapFixtures('swap').preparing;
      await h.repo.mintSwap.operationRepository.create({
        ...parent,
        destinationMintUrl: h.mint.mintUrl,
        destinationQuote: { mintUrl: h.mint.mintUrl, method: 'bolt11', quoteId: 'b' },
      });

      const error = await h.coco.ops.mint.batch
        .execute({
          mintUrl: h.mint.mintUrl,
          method: 'bolt11',
          members: [{ quoteId: 'a' }, { quoteId: 'b' }],
        })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(MintSwapChildOperationError);
      expect((error as MintSwapChildOperationError).parentOperationId).toBe('swap');
      expect(await h.coco.ops.mint.batch.listInFlight()).toEqual([]);
      expect(h.mint.batchRequests).toHaveLength(0);
    });
  });
});

describe('Batch Mint admission races', () => {
  let h: BatchMintHarness;

  beforeEach(async () => {
    h = await createBatchMintHarness();
  });

  async function openSession(
    processor: NonNullable<CocoConfig['processors']>['mintOperationProcessor'],
  ) {
    await h.dispose();
    h = await createBatchMintHarness({
      repo: h.repo,
      mint: h.mint,
      processors: { mintOperationProcessor: processor },
    });
  }

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
  });

  it('admits exactly one of a batch and a standalone claim for the same BOLT11 quote', async () => {
    for (const quote of ['a', 'b'])
      await h.quote({ quote, method: 'bolt11', amount: 10, amountPaid: 10 });

    const [batch, standalone] = await Promise.allSettled([
      h.coco.ops.mint.batch.execute({
        mintUrl: h.mint.mintUrl,
        method: 'bolt11',
        members: [{ quoteId: 'a' }, { quoteId: 'b' }],
      }),
      h.coco.ops.mint.prepare({
        quote: { mintUrl: h.mint.mintUrl, method: 'bolt11', quoteId: 'b' },
        amount: 10,
      }),
    ]);

    expect([batch.status, standalone.status].sort()).toEqual(['fulfilled', 'rejected']);
    if (batch.status === 'fulfilled') {
      expect(batch.value.state).toBe('finalized');
      expect(await h.coco.ops.mint.listByQuote({ mintUrl: h.mint.mintUrl, quoteId: 'b' })).toEqual(
        [],
      );
    } else {
      expect(batch.reason).toBeInstanceOf(BatchMintAdmissionError);
      expect(h.mint.batchRequests).toHaveLength(0);
    }
  });

  it('admits exactly one of two batches that share a BOLT11 quote', async () => {
    for (const quote of ['a', 'b', 'c'])
      await h.quote({ quote, method: 'bolt11', amount: 10, amountPaid: 10 });

    const results = await Promise.allSettled([
      h.coco.ops.mint.batch.execute({
        mintUrl: h.mint.mintUrl,
        method: 'bolt11',
        members: [{ quoteId: 'a' }, { quoteId: 'b' }],
      }),
      h.coco.ops.mint.batch.execute({
        mintUrl: h.mint.mintUrl,
        method: 'bolt11',
        members: [{ quoteId: 'c' }, { quoteId: 'b' }],
      }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(BatchMintAdmissionError);
    expect((rejected.reason as BatchMintAdmissionError).quoteId).toBe('b');
    expect(h.mint.batchRequests).toHaveLength(1);
  });

  for (const method of ['bolt12', 'onchain'] as const) {
    it(`reserves a funded ${method} quote at preparation even when both draws fit`, async () => {
      const remote = await h.quote({
        quote: 'q',
        method,
        amountPaid: 0,
        pubkey: ownedKey.publicKeyHex,
      });
      const quote = { mintUrl: h.mint.mintUrl, method, quoteId: 'q' };
      const prepare = (amount: number) => h.coco.ops.mint.prepare({ quote, amount });

      await expect(prepare(6)).rejects.toMatchObject({ reason: 'insufficient_balance' });
      expect(h.eventNames()).toEqual([]);
      remote.amountPaid = 10;
      await h.coco.quotes.mint.refresh(quote);

      const results = await Promise.allSettled([prepare(6), prepare(4)]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({
        reason: 'quote_busy',
      });
      expect(h.eventNames()).toEqual(['mint-op:pending']);
      const [owner] = await h.coco.ops.mint.listByQuote(quote);
      expect(owner?.state).toBe('pending');
      await h.coco.ops.mint.execute(owner!.id);
      await h.coco.ops.mint.execute((await prepare(10 - owner!.amount.toNumber())).id);
      expect(remote.amountIssued).toBe(10);
      expect((await h.coco.ops.mint.listByQuote(quote)).map((op) => op.state)).toEqual([
        'finalized',
        'finalized',
      ]);
    });

    it(`holds every ${method} batch member through an unresolved outcome`, async () => {
      for (const quote of ['a', 'b', 'c'])
        await h.quote({ quote, method, amountPaid: 10, pubkey: ownedKey.publicKeyHex });
      const mintUrl = h.mint.mintUrl;
      const batch = (quoteId: string, amount: number) =>
        h.coco.ops.mint.batch.execute({
          mintUrl,
          method,
          members: [{ quoteId }, { quoteId: 'b', amount }],
        });
      h.mint.batchBehaviors.push('network');
      expect((await batch('a', 6)).state).toBe('executing');
      await expect(batch('c', 4)).rejects.toMatchObject({ reason: 'unclaimable', quoteId: 'b' });
      await expect(
        h.coco.ops.mint.prepare({ quote: { mintUrl, method, quoteId: 'b' }, amount: 4 }),
      ).rejects.toMatchObject({ reason: 'quote_busy' });
      expect(h.mint.batchRequests).toHaveLength(1);
      expect(
        (await h.coco.ops.mint.prepare({ quote: { mintUrl, method, quoteId: 'c' }, amount: 10 }))
          .state,
      ).toBe('pending');
    });
  }

  it('admits only one of two concurrent reusable batches even when both draws fit', async () => {
    for (const quote of ['a', 'b', 'c'])
      await h.quote({ quote, method: 'onchain', amountPaid: 10, pubkey: ownedKey.publicKeyHex });

    const results = await Promise.allSettled([
      h.coco.ops.mint.batch.execute({
        mintUrl: h.mint.mintUrl,
        method: 'onchain',
        members: [{ quoteId: 'a' }, { quoteId: 'b', amount: 6 }],
      }),
      h.coco.ops.mint.batch.execute({
        mintUrl: h.mint.mintUrl,
        method: 'onchain',
        members: [{ quoteId: 'c' }, { quoteId: 'b', amount: 4 }],
      }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect([4, 6]).toContain(h.mint.quotes.get('b')!.amountIssued);
  });

  for (const batchMintQuotes of [true, false]) {
    it(`keeps automatic claiming away from reserved quotes with batchMintQuotes: ${batchMintQuotes}`, async () => {
      for (const quote of ['a', 'b'])
        await h.quote({ quote, method: 'bolt11', amount: 10, amountPaid: 10 });
      h.mint.batchBehaviors.push('network');
      const executing = await h.coco.ops.mint.batch.execute({
        mintUrl: h.mint.mintUrl,
        method: 'bolt11',
        members: [{ quoteId: 'a' }, { quoteId: 'b' }],
      });
      expect(executing.state).toBe('executing');

      await h.quote({ quote: 'unreserved', method: 'bolt11', amount: 10, amountPaid: 10 });
      // A new Session also replays the ambiguous batch once during startup recovery.
      h.mint.batchBehaviors.push('network');
      await openSession({ batchMintQuotes, processIntervalMs: 20 });
      await h.coco.waitForMintOperationProcessor();

      expect((await h.coco.ops.mint.batch.get(executing.id))?.state).toBe('executing');
      expect(h.mint.batchRequests).toHaveLength(2);
      expect(h.mint.batchRequests[1]).toEqual(h.mint.batchRequests[0]);
      expect(
        h.mint.requests
          .filter(({ path }) => path === '/v1/mint/bolt11')
          .map(({ body }) => (body as { quote: string }).quote),
      ).toEqual(['unreserved']);
      expect(
        (await h.coco.ops.mint.listByQuote({ mintUrl: h.mint.mintUrl, quoteId: 'unreserved' })).map(
          (operation) => operation.state,
        ),
      ).toEqual(['finalized']);
      for (const quoteId of ['a', 'b']) {
        expect(await h.coco.ops.mint.listByQuote({ mintUrl: h.mint.mintUrl, quoteId })).toEqual([]);
      }
    });
  }
});
