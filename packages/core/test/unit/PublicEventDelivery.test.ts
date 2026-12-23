import { Amount } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { initializeCoco, type Manager } from '../../Manager.ts';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote.ts';
import type { MintOperation } from '../../operations/mint/MintOperation.ts';
import type { Plugin } from '../../plugin.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';

describe.each(['memory', 'sqlite'] as const)('public event delivery (%s)', (adapter) => {
  const mintUrl = 'https://events.test';
  let database: Database | undefined;
  let mint: FakeBatchMint;
  let coco: Manager;

  async function start(
    automatic = false,
    plugins: Plugin[] = [],
    seedGetter = async () => new Uint8Array(64).fill(5),
  ) {
    mint = new FakeBatchMint(mintUrl);
    mint.install();
    database = adapter === 'sqlite' ? new Database(':memory:') : undefined;
    const repo = database
      ? new SqlStorageRepositories({ database: new SqliteDb({ database }) })
      : new MemoryRepositories();
    coco = await initializeCoco({
      repo,
      plugins,
      seedGetter,
      requestRateLimit: { disabled: true },
      watchers: {
        mintOperationWatcher: { disabled: true },
        proofStateWatcher: { disabled: true },
        meltQuoteWatcher: { disabled: true },
      },
      processors: {
        mintOperationProcessor: { disabled: !automatic, processIntervalMs: 1 },
        meltSettlementProcessor: { disabled: true },
        mintSwapOperationProcessor: { disabled: true },
      },
    });
    await coco.mint.addMint(mintUrl, { trusted: true });
    return repo;
  }

  afterEach(async () => {
    await coco?.dispose();
    mint.uninstall();
    database?.close();
  });

  async function pay() {
    const { quoteId } = await coco.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 8 });
    // Drain any creation notification so only the payment can schedule this claim.
    await coco.waitForMintOperationProcessor();
    mint.quotes.get(quoteId)!.amountPaid = 8;
    return coco.quotes.mint.refresh({ mintUrl, quoteId });
  }

  it('invalidates cached Wallet Instances immediately on login and logout', async () => {
    let locked = false;
    await start(false, [], async () => {
      if (locked) throw new Error('Wallet Seed unavailable');
      return new Uint8Array(64).fill(5);
    });
    const createQuote = () =>
      coco.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 8, locked: false });
    const release = Promise.withResolvers<void>();
    coco.once('auth-session:updated', () => release.promise);
    coco.once('auth-session:deleted', () => release.promise);
    try {
      // An unlocked quote can use an existing Wallet Instance without reloading the seed.
      await createQuote();
      locked = true;
      await createQuote();
      await coco.auth.login(mintUrl, { access_token: 'test-token' });
      await expect(createQuote()).rejects.toThrow('Wallet Seed unavailable');

      locked = false;
      await createQuote();
      locked = true;
      await coco.auth.logout(mintUrl);
      await expect(createQuote()).rejects.toThrow('Wallet Seed unavailable');
    } finally {
      release.resolve();
    }
  });

  it('schedules and drains automatic claims while an earlier plugin is still waiting', async () => {
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    await start(true, [
      {
        name: 'slow-plugin',
        onReady(ctx) {
          return ctx.on('mint-quote:updated', async ({ quote }) => {
            if (quote.state !== 'PAID') return;
            calls.push('plugin');
            await release.promise;
            calls.push('finished');
          });
        },
      },
    ]);
    coco.on('mint-quote:updated', ({ quote }) => {
      if (quote.state === 'PAID') calls.push('app');
    });

    try {
      const quote = await pay();
      await coco.waitForMintOperationProcessor();
      expect(calls).toEqual(['plugin', 'app']);
      expect(await coco.ops.mint.listByQuote(quote)).toMatchObject([{ state: 'finalized' }]);
    } finally {
      release.resolve();
    }
  });

  it.each(['mint-op:executing', 'history:updated'] as const)(
    'can await execution of the same Mint Operation from %s',
    async (event) => {
      await start();
      const pending = await coco.ops.mint.prepare({ quote: await pay(), amount: 8 });
      const nested = Promise.withResolvers<MintOperation>();
      coco.once(event, async () => {
        nested.resolve(coco.ops.mint.execute(pending.id));
        await nested.promise;
      });

      const result = await coco.ops.mint.execute(pending.id);
      expect(result.state).toBe('finalized');
      expect(await nested.promise).toMatchObject({ id: pending.id, state: 'finalized' });
      expect(mint.requests.filter(({ path }) => path === '/v1/mint/bolt11')).toHaveLength(1);
    },
  );

  it('lets a plugin execute the pending Mint Operation during automatic claiming', async () => {
    const nested = Promise.withResolvers<MintOperation>();
    await start(true, [
      {
        name: 'claim-pending',
        onReady(ctx) {
          return ctx.once('mint-op:pending', async ({ operationId }) => {
            nested.resolve(ctx.ops.mint.execute(operationId));
            await nested.promise;
          });
        },
      },
    ]);

    const quote = await pay();
    await coco.waitForMintOperationProcessor();
    const result = await nested.promise;
    expect(result.state).toBe('finalized');
    expect(await coco.ops.mint.listByQuote(quote)).toMatchObject([
      { id: result.id, state: 'finalized' },
    ]);
    expect(mint.requests.filter(({ path }) => path === '/v1/mint/bolt11')).toHaveLength(1);
  });

  it('can await disposal from mint-op:finalized during automatic claiming', async () => {
    await start(true);
    const disposed = Promise.withResolvers<void>();
    coco.once('mint-op:finalized', async () => {
      await coco.dispose();
      disposed.resolve();
    });

    await pay();
    await disposed.promise;
    expect(mint.requests.filter(({ path }) => path === '/v1/mint/bolt11')).toHaveLength(1);
  });

  it.each(['melt-op:prepared', 'mint:metadata-refreshed'] as const)(
    'can prepare another operation at the same mint from %s',
    async (event) => {
      const repo = await start();
      const first = await pay();
      const second = await pay();
      const nested = Promise.withResolvers<MintOperation>();
      const prepareNext = async () => {
        nested.resolve(coco.ops.mint.prepare({ quote: second, amount: 8 }));
        await nested.promise;
      };

      if (event === 'melt-op:prepared') {
        await coco.ops.mint.execute(await coco.ops.mint.prepare({ quote: first, amount: 8 }));
        // The HTTP fixture supports issuance but has no Melt quote endpoint.
        const quote = meltQuoteFromBolt11Response(mintUrl, {
          quote: 'melt',
          request: 'invoice',
          amount: Amount.from(8),
          fee_reserve: Amount.zero(),
          unit: 'sat',
          expiry: 9_999_999_999,
          state: 'UNPAID',
          payment_preimage: null,
        });
        await repo.meltQuoteRepository.upsertMeltQuote(quote);
        coco.once(event, prepareNext);
        expect((await coco.ops.melt.prepare({ quote })).state).toBe('prepared');
      } else {
        const stored = await repo.mintRepository.getMintByUrl(mintUrl);
        await repo.mintRepository.updateMint({ ...stored!, updatedAt: 0 });
        coco.once(event, prepareNext);
        expect((await coco.ops.mint.prepare({ quote: first, amount: 8 })).state).toBe('pending');
      }

      expect(await nested.promise).toMatchObject({ quoteId: second.quoteId, state: 'pending' });
    },
  );
});
