import { Amount, OutputData } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { initializeCoco, type Manager } from '../../Manager.ts';
import type { Repositories } from '../../repositories/index.ts';
import {
  type MemoryLegacyMintQuoteRepository,
  MemoryRepositories,
} from '../../repositories/memory';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';
import { mintQuoteFromBolt11Fixture } from '../normalizedMintQuoteFixtures.ts';

describe.each(['memory', 'sqlite'] as const)('Legacy Mint Quote import (%s)', (adapter) => {
  const mintUrl = 'https://legacy-mint.test';
  const quoteId = 'legacy';
  const identity = { mintUrl, quoteId };
  let mint: FakeBatchMint;
  let repo: Repositories;
  let manager: Manager;
  let directory: string | undefined;
  let database: Database | undefined;
  let seed: Uint8Array;
  let outputAllocations: number;

  async function start(autoClaimMintQuotes = false) {
    if (directory) {
      database = new Database(join(directory, 'wallet.sqlite'));
      repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
    }
    manager = await initializeCoco({
      repo,
      seedGetter: async () => seed,
      outputDataCreator: makeOutputDataCreator({
        createDeterministicData(...args) {
          outputAllocations++;
          return OutputData.createDeterministicData(...args);
        },
      }),
      watchers: {
        mintOperationWatcher: { disabled: true },
        proofStateWatcher: { disabled: true },
        meltQuoteWatcher: { disabled: true },
      },
      processors: {
        mintOperationProcessor: { autoClaimMintQuotes, processIntervalMs: 1 },
        mintSwapOperationProcessor: { disabled: true },
        meltSettlementProcessor: { disabled: true },
      },
    });
  }

  async function stop() {
    await manager?.dispose();
    database?.close();
    database = undefined;
  }

  beforeEach(async () => {
    outputAllocations = 0;
    seed = crypto.getRandomValues(new Uint8Array(64));
    if (adapter === 'sqlite') directory = mkdtempSync(join(tmpdir(), 'legacy-mint-'));
    else repo = new MemoryRepositories();
    mint = new FakeBatchMint(mintUrl);
    mint.install();
    await start();
    await manager.mint.addMint(mintUrl, { trusted: true });
    await repo.counterRepository.setCounter(mintUrl, mint.keysetId(), 17);
    mint.requests.length = 0;
  });

  afterEach(async () => {
    await stop();
    mint.uninstall();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function storeLegacyQuote(
    state: 'UNPAID' | 'PAID',
    { quote = quoteId, unit = 'sat' } = {},
  ) {
    const { request, expiry } = mint.addQuote({
      method: 'bolt11',
      quote,
      unit,
      amount: 8,
      amountPaid: state === 'PAID' ? 8 : 0,
    });
    if (database) {
      database.run(
        `INSERT INTO coco_cashu_mint_quotes (mintUrl, quote, state, request, amount, unit, expiry)
         VALUES (?, ?, ?, ?, '8', ?, ?)`,
        [mintUrl, quote, state, request, unit, expiry],
      );
    } else {
      const legacy = repo.legacyMintQuoteRepository as MemoryLegacyMintQuoteRepository;
      await legacy.upsertMintQuote(
        mintQuoteFromBolt11Fixture(mintUrl, {
          quote,
          request,
          state,
          amount: Amount.from(8),
          unit,
          expiry,
        }),
      );
    }
  }

  it.each(['PAID', 'UNPAID'] as const)(
    'imports a %s quote once at startup without preparing or issuing on retry or restart',
    async (state) => {
      await storeLegacyQuote(state);
      for (let session = 0; session < 2; session++) {
        await stop();
        await start();
        const quote = await manager.quotes.mint.get(identity);
        expect(quote).toMatchObject({
          ...identity,
          method: 'bolt11',
          state,
          amount: Amount.from(8),
          amountPaid: Amount.from(state === 'PAID' ? 8 : 0),
          amountIssued: Amount.zero(),
        });
        expect(await manager.reconcileLegacyMintQuotes(mintUrl)).toEqual({
          reconciled: [],
          skipped: [quoteId],
        });
        await manager.waitForMintOperationProcessor();
        expect(await manager.quotes.mint.listPending()).toEqual([quote!]);
        expect(await manager.ops.mint.listByQuote(identity)).toEqual([]);
        expect(await manager.ops.mint.batch.listByQuote(identity)).toEqual([]);
        expect(await manager.history.getPaginatedHistory()).toEqual([]);
        expect(outputAllocations).toBe(0);
        expect((await repo.counterRepository.getCounter(mintUrl, mint.keysetId()))?.counter).toBe(
          17,
        );
        expect(mint.requests).toEqual([]);
      }
    },
  );

  it('lets the processor discover and claim the imported quote when enabled', async () => {
    await storeLegacyQuote('PAID');
    await stop();
    await start(true);
    await manager.waitForMintOperationProcessor();
    expect(await manager.ops.mint.listByQuote(identity)).toMatchObject([{ state: 'finalized' }]);
    expect(outputAllocations).toBe(1);
    expect(mint.signed.size).toBe(1);
  });

  it('keeps canonical data even if the legacy row reports more paid value', async () => {
    const canonical = await manager.quotes.mint.import({
      mintUrl,
      method: 'bolt11',
      quote: {
        quote: quoteId,
        request: 'canonical-invoice',
        state: 'UNPAID',
        amount: Amount.from(8),
        unit: 'sat',
        expiry: null,
      },
    });
    await storeLegacyQuote('PAID');
    await stop();
    await start();
    expect(await manager.quotes.mint.get(identity)).toEqual(canonical);
    expect(await manager.ops.mint.listByQuote(identity)).toEqual([]);
    expect(mint.requests).toEqual([]);
  });

  it('leaves a paid legacy quote alone at an untrusted mint', async () => {
    await storeLegacyQuote('PAID');
    await manager.mint.untrustMint(mintUrl);
    await stop();
    await start();
    expect(await manager.quotes.mint.get(identity)).toBeNull();
    expect(await manager.reconcileLegacyMintQuotes()).toEqual({
      reconciled: [],
      skipped: [quoteId],
    });
    expect(mint.requests).toEqual([]);
  });

  it('continues importing other quotes when the mint no longer offers a legacy unit', async () => {
    await storeLegacyQuote('PAID', { quote: 'retired', unit: 'eur' });
    await storeLegacyQuote('UNPAID');
    expect(await manager.reconcileLegacyMintQuotes()).toEqual({
      reconciled: [quoteId],
      skipped: ['retired'],
    });
    expect(await manager.quotes.mint.get({ mintUrl, quoteId: 'retired' })).toBeNull();
    expect(await manager.quotes.mint.get(identity)).toMatchObject({ state: 'UNPAID' });
    expect(outputAllocations).toBe(0);
    expect(mint.requests).toEqual([]);
  });

  it('reports a single import and quote update across overlapping reconciliations', async () => {
    await storeLegacyQuote('PAID');
    const updates: string[] = [];
    manager.on('mint-quote:updated', ({ quoteId }) => {
      updates.push(quoteId);
    });
    const results = await Promise.all([
      manager.reconcileLegacyMintQuotes(),
      manager.reconcileLegacyMintQuotes(mintUrl),
    ]);
    expect(results.flatMap((result) => result.reconciled)).toEqual([quoteId]);
    expect(results.flatMap((result) => result.skipped)).toEqual([quoteId]);
    expect(updates).toEqual([quoteId]);
  });
});
