import { Database } from 'bun:sqlite';
import { Amount, JSONInt } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { initializeCoco, type Manager } from '../../Manager.ts';
import type { BatchSubscriptionHandle } from '../../infra/SubscriptionManager.ts';
import type { MintQuote } from '../../models/MintQuote.ts';
import type { MintMethodQuoteSnapshot } from '../../operations/mint/MintMethodHandler.ts';
import type { Repositories } from '../../repositories/index.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { testMintInfo } from '../fixtures/MintMetadata.ts';
import { waitFor } from '../waitFor.ts';
import {
  mintQuoteFromBolt11Fixture,
  mintQuoteFromBolt12Fixture,
  mintQuoteFromOnchainFixture,
} from '../normalizedMintQuoteFixtures.ts';

const mintUrl = 'https://quote-notifications.test';
const identity = { mintUrl, quoteId: 'watched' };
const base = { quote: identity.quoteId, request: 'payment-request', unit: 'sat', expiry: null };
const pubkey = '02'.padEnd(66, '1');

class QuoteSocket extends EventTarget {
  send(_data: string) {}
  close() {}

  notify(subId: string, payload: Record<string, unknown>) {
    const data = JSONInt.stringify({
      jsonrpc: '2.0',
      method: 'subscribe',
      params: { subId, payload },
    });
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

it.each(['bolt11', 'bolt12', 'onchain'] as const)(
  'delivers a %s quote from the CDK WebSocket while status polling is held',
  async (method) => {
    const liveMintUrl = process.env.MINT_URL ?? 'http://localhost:3338';
    const unit = process.env.CUSTOM_UNIT ?? 'sat';
    const manager = await initializeCoco({
      repo: new MemoryRepositories(),
      seedGetter: async () => new Uint8Array(64).fill(1),
      watchers: {
        mintOperationWatcher: { disabled: true },
        proofStateWatcher: { disabled: true },
        meltQuoteWatcher: { disabled: true },
      },
      processors: {
        mintOperationProcessor: { disabled: true },
        meltSettlementProcessor: { disabled: true },
        mintSwapOperationProcessor: { disabled: true },
      },
      requestRateLimit: { disabled: true },
    });
    const releasePoll = Promise.withResolvers<void>();
    try {
      await manager.mint.addMint(liveMintUrl, { trusted: true });
      const kind = `${method}_mint_quote` as const;
      const info = await manager.mint.getMintInfo(liveMintUrl);
      const supportsNotifications = info.nuts[17]?.supported.some(
        (entry) => entry.unit === unit && entry.commands.some((command) => command === kind),
      );
      if (method !== 'bolt11' && !supportsNotifications) return;
      // CDK's fake backend cannot convert an amountless BOLT12 payment to a custom unit.
      const fixedOffer = method === 'bolt12' && unit !== 'sat';
      const quote = await manager.quotes.mint.create(
        method === 'bolt11' || fixedOffer
          ? { mintUrl: liveMintUrl, method, amount: { amount: 8, unit } }
          : { mintUrl: liveMintUrl, method, unit },
      );
      if (method !== 'bolt11' || info.nuts[20]?.supported) expect(quote.pubkey).toBeTruthy();
      const originalFetch = globalThis.fetch;
      const fetch = spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
        await releasePoll.promise;
        return originalFetch(input, init);
      }) as typeof globalThis.fetch);
      try {
        const snapshots: MintMethodQuoteSnapshot[] = [];
        await manager.subscriptions.subscribe(liveMintUrl, kind, [quote.quoteId], (payload) => {
          if (method !== 'bolt11' || ('state' in payload && payload.state === 'PAID'))
            snapshots.push(payload);
        });
        await waitFor(() => snapshots.length > 0, 10_000);
        const snapshot = snapshots[0]!;
        expect(snapshot).toMatchObject({
          quote: quote.quoteId,
          request: quote.request,
          method,
          unit,
          amount_issued: Amount.zero(),
        });
        expect(snapshot.amount_paid).toBeInstanceOf(Amount);
        if (method === 'bolt11') {
          expect(snapshot).toMatchObject({ amount: Amount.from(8), amount_paid: Amount.from(8) });
        }
        if (method === 'bolt12')
          expect(snapshot).toMatchObject({ amount: fixedOffer ? Amount.from(8) : null });
      } finally {
        releasePoll.resolve();
        fetch.mockRestore();
      }
    } finally {
      await manager.dispose();
    }
  },
  15000,
);

// A controlled mint can interleave WS with the regular single/batch poll and emit a timestamp-only
// update, malformed frames, and deliberately stale accounting.
describe.each(['memory', 'sqlite'] as const)('mint quote notification delivery (%s)', (adapter) => {
  let manager: Manager | undefined;
  let database: Database | undefined;
  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
    database?.close();
    database = undefined;
  });

  async function createRepositories(method: string, batchLimit: number): Promise<Repositories> {
    database = adapter === 'sqlite' ? new Database(':memory:') : undefined;
    const repositories = database
      ? new SqlStorageRepositories({ database: new SqliteDb({ database }) })
      : new MemoryRepositories();
    await repositories.init();
    await repositories.mintRepository.addNewMint({
      mintUrl,
      name: 'Subscriptions',
      trusted: true,
      createdAt: 1,
      updatedAt: Math.floor(Date.now() / 1000),
      mintInfo: {
        ...testMintInfo,
        nuts: {
          ...testMintInfo.nuts,
          ...(batchLimit ? { '29': { methods: [method], max_batch_size: batchLimit } } : {}),
        },
      },
    });
    return repositories;
  }

  function start(repositories: Repositories, socket = new QuoteSocket()) {
    return initializeCoco({
      repo: repositories,
      seedGetter: async () => new Uint8Array(64).fill(1),
      webSocketFactory: () => socket,
      watchers: { proofStateWatcher: { disabled: true }, meltQuoteWatcher: { disabled: true } },
      processors: {
        mintOperationProcessor: { disabled: true },
        meltSettlementProcessor: { disabled: true },
        mintSwapOperationProcessor: { disabled: true },
      },
      subscriptions: { fastPollingIntervalMs: 60_000, slowPollingIntervalMs: 60_000 },
      requestRateLimit: { disabled: true },
    });
  }

  /** Delay the trusted lookup, leaving the revocation's own read and transaction gate free. */
  function delayMintLookup(repo: Repositories, beforeReturn: () => Promise<void>) {
    repo.mintRepository = new Proxy(repo.mintRepository, {
      get(target, prop) {
        if (prop !== 'findMintByUrl') return Reflect.get(target, prop);
        return async (url: string) => {
          const mint = await target.findMintByUrl(url);
          if (mint?.trusted) await beforeReturn();
          return mint;
        };
      },
    });
  }

  it.each([false, true])(
    'cancels the watched quote poll when trust is revoked during discovery (batch %j)',
    async (batch) => {
      const repo = await createRepositories('bolt11', batch ? 10 : 0);
      await repo.mintQuoteRepository.upsertMintQuote(
        mintQuoteFromBolt11Fixture(mintUrl, { ...base, amount: Amount.from(10), state: 'UNPAID' }),
      );
      const lookup = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      delayMintLookup(repo, () => {
        lookup.resolve();
        return release.promise;
      });
      const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
      try {
        manager = await start(repo);
        await lookup.promise;
        await manager.mint.untrustMint(mintUrl);
        release.resolve();
        // Both adapters complete the resumed local reads and dispatch in microtasks.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        fetch.mockRestore();
      }
    },
  );

  it('only checks filters still active when mint metadata is ready', async () => {
    const repo = await createRepositories('bolt11', 2);
    const active = ['first', 'second', 'kept'];
    // Retire one interest during each pending read, leaving a sibling to be polled.
    const ready = Promise.withResolvers<BatchSubscriptionHandle>();
    delayMintLookup(repo, async () => {
      const handle = await ready.promise;
      if (active.length > 1) await handle.removeFilter(active.shift()!);
    });
    const checked = Promise.withResolvers<string[]>();
    const fetch = spyOn(globalThis, 'fetch').mockImplementation((async (_url, init) => {
      const { quotes } = JSON.parse(String(init?.body)) as { quotes: string[] };
      checked.resolve(quotes);
      return Response.json(
        quotes.map((quote) => ({ ...base, quote, amount: 10, state: 'UNPAID' })),
      );
    }) as typeof globalThis.fetch);
    try {
      manager = await start(repo);
      const handle = await manager.subscriptions.subscribeBatch(
        mintUrl,
        'bolt11_mint_quote',
        active,
      );
      ready.resolve(handle);
      expect(await checked.promise).toEqual(active);
    } finally {
      fetch.mockRestore();
    }
  });

  it('polls only remaining interests when a stale token read fails during unsubscribe', async () => {
    const repo = await createRepositories('bolt12', 2);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    repo.mintQuoteRepository = new Proxy(repo.mintQuoteRepository, {
      get(target, prop) {
        if (prop !== 'getMintQuote') return Reflect.get(target, prop);
        return async () => {
          reading.resolve();
          await release.promise;
          throw new Error('quote storage unavailable');
        };
      },
    });
    const checked = Promise.withResolvers<string[]>();
    const fetch = spyOn(globalThis, 'fetch').mockImplementation((async (_url, init) => {
      const { quotes } = JSON.parse(String(init?.body)) as { quotes: string[] };
      checked.resolve(quotes);
      return Response.json(
        quotes.map((quote) => ({
          ...base,
          quote,
          pubkey,
          amount: null,
          amount_paid: 10,
          amount_issued: 0,
        })),
      );
    }) as typeof globalThis.fetch);
    try {
      manager = await start(repo);
      const delivered = Promise.withResolvers<string>();
      const handle = await manager.subscriptions.subscribeBatch(
        mintUrl,
        'bolt12_mint_quote',
        ['retired', 'kept'],
        (payload) => delivered.resolve(payload.quote),
      );
      await reading.promise;
      await handle.removeFilter('retired');
      release.resolve();
      expect(await checked.promise).toEqual(['kept']);
      expect(await delivered.promise).toBe('kept');
    } finally {
      release.resolve();
      fetch.mockRestore();
    }
  });

  it.each(['bolt11', 'bolt12', 'onchain'] as const)(
    'delivers normalized %s observations across transports',
    async (method) => {
      // A mint advertising a batch size of one still uses the NUT-29 endpoint.
      const batch = adapter === 'sqlite';
      const repositories = await createRepositories(method, batch ? 1 : 0);
      const initial = {
        ...base,
        expiry: method === 'bolt11' ? null : 1,
        pubkey,
        amount_paid: Amount.zero(),
        amount_issued: Amount.zero(),
        updated_at: 99,
      };
      const quote =
        method === 'bolt11'
          ? mintQuoteFromBolt11Fixture(mintUrl, { ...initial, amount: Amount.from(10) })
          : method === 'bolt12'
            ? mintQuoteFromBolt12Fixture(mintUrl, { ...initial, amount: null })
            : mintQuoteFromOnchainFixture(mintUrl, initial);
      await repositories.mintQuoteRepository.upsertMintQuote(
        quote.reusable ? { ...quote, staleAccountingToken: 'mint:earlier' } : quote,
      );

      const full = {
        ...base,
        expiry: initial.expiry,
        pubkey,
        ...(method === 'bolt11' ? { amount: 10 } : method === 'bolt12' ? { amount: null } : {}),
      };
      const paid = {
        ...full,
        unit: ' SAT ',
        amount_paid: 10,
        amount_issued: 0,
        updated_at: 100,
        ...(method === 'bolt11' ? { state: 'UNPAID' } : {}),
      };
      const releasePoll = Promise.withResolvers<void>();
      const path = '/v1/mint/quote/' + method + '/' + (batch ? 'check' : identity.quoteId);
      const requests: string[] = [];
      const fetch = spyOn(globalThis, 'fetch').mockImplementation((async (url, init) => {
        requests.push((init?.method ?? 'GET') + ' ' + new URL(String(url)).pathname);
        await releasePoll.promise;
        return Response.json(batch ? [paid] : paid);
      }) as typeof globalThis.fetch);
      try {
        const socket = new QuoteSocket();
        manager = await start(repositories, socket);
        const events: MintQuote[] = [];
        manager.on('mint-quote:updated', ({ quote }) => {
          events.push(quote);
        });
        const edits: boolean[] = [];
        await manager.subscriptions.subscribeBatch(
          mintUrl,
          `${method}_mint_quote`,
          [identity.quoteId],
          (payload) => {
            // This subscriber shares its snapshot with the watcher and the next callback.
            edits.push(Reflect.set(payload, 'request', '[redacted]'));
          },
        );
        const callbacks: Readonly<MintMethodQuoteSnapshot>[] = [];
        const { subId } = await manager.subscriptions.subscribe(
          mintUrl,
          `${method}_mint_quote`,
          [identity.quoteId],
          (payload) => {
            callbacks.push(payload);
          },
        );
        releasePoll.resolve();
        await waitFor(() => callbacks.length > 0 && events.length > 0, 2000);
        expect(events[0]).not.toHaveProperty('staleAccountingToken');
        socket.notify(subId, { ...paid, unit: 'SAT', amount_paid: '10', expiry: paid.expiry ?? 0 });
        socket.notify(subId, {
          ...paid,
          expiry: paid.expiry ?? 0,
          updated_at: 101,
          state: 'UNPAID',
        });
        expect(callbacks.map((p) => p.updated_at)).toEqual([100, 100, 101]);
        expect(edits).toEqual([false, false, false]);
        for (const snapshot of callbacks) {
          expect(Object.isFrozen(snapshot)).toBe(true);
          expect(snapshot.amount_paid).toBeInstanceOf(Amount);
          expect(snapshot.amount_issued).toBeInstanceOf(Amount);
          expect(snapshot.request).toBe(base.request);
          expect(snapshot.unit).toBe('sat');
          if (method === 'bolt11') {
            expect(snapshot).toMatchObject({ amount: Amount.from(10), state: 'PAID' });
          } else if (method === 'bolt12') {
            expect(snapshot).toMatchObject({ amount: null });
          }
        }
        expect(events.map((q) => q.remoteUpdatedAt)).toEqual([100]);
        socket.notify(subId, { quote: identity.quoteId });
        socket.notify(subId, { ...full, amount_paid: 11, state: 'PAID' });
        socket.notify(subId, { ...paid, quote: 'foreign' });
        socket.notify(subId, { ...paid, amount_issued: 11 });
        socket.notify(subId, { ...paid, amount_paid: 'invalid' });
        socket.notify(subId, { ...paid, method: 'unsupported' });
        expect(callbacks).toHaveLength(3);
        socket.notify(subId, { ...paid, updated_at: 200, request: 'foreign-request' });
        socket.notify(subId, { ...paid, updated_at: 200, pubkey: 'different' });
        if (method !== 'onchain') socket.notify(subId, { ...paid, updated_at: 200, amount: 99 });
        socket.notify(subId, { ...paid, updated_at: 98, amount_paid: 0 });
        socket.notify(subId, { ...paid, updated_at: 101, amount_paid: 11 });
        if (method === 'bolt11') {
          socket.notify(subId, { ...paid, updated_at: 102, amount_issued: 10 });
          expect(callbacks.at(-1)).toMatchObject({ state: 'ISSUED' });
        } else {
          socket.notify(subId, { ...paid, updated_at: 102, amount_issued: 4 });
          socket.notify(subId, { ...paid, updated_at: 103, amount_issued: 10 });
          const repaid = { ...paid, amount_paid: 9007199254740993n, amount_issued: 10 };
          socket.notify(subId, { ...repaid, updated_at: 104 });
          socket.notify(subId, { ...repaid, updated_at: 105 });
        }

        // Disposal drains the watcher's admitted writes, including the silent freshness update.
        await manager.dispose();
        const stored = await manager.quotes.mint.get(identity);
        expect(stored?.remoteUpdatedAt).toBe(method === 'bolt11' ? 102 : 105);
        expect(stored?.amountPaid.toString()).toBe(method === 'bolt11' ? '10' : '9007199254740993');
        expect(stored?.amountIssued.toString()).toBe('10');
        expect(events.map((q) => q.remoteUpdatedAt)).toEqual(
          method === 'bolt11' ? [100, 102] : [100, 102, 103, 104],
        );
        expect(requests).toEqual([(batch ? 'POST ' : 'GET ') + path]);
      } finally {
        releasePoll.resolve();
        fetch.mockRestore();
      }
    },
  );
});
