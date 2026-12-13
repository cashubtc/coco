import { Database } from 'bun:sqlite';
import { Amount, JSONInt } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { initializeCoco, type Manager } from '../../Manager.ts';
import type { MintQuote } from '../../models/MintQuote.ts';
import type { MintMethodQuoteSnapshot } from '../../operations/mint/MintMethodHandler.ts';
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

  it.each(['bolt11', 'bolt12', 'onchain'] as const)(
    'delivers normalized %s observations across transports',
    async (method) => {
      database = adapter === 'sqlite' ? new Database(':memory:') : undefined;
      const repositories = database
        ? new SqlStorageRepositories({ database: new SqliteDb({ database }) })
        : new MemoryRepositories();
      await repositories.init();
      // Exercise both the single and NUT-29 batch endpoints.
      const batch = adapter === 'sqlite';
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
            ...(batch ? { '29': { methods: [method], max_batch_size: 10 } } : {}),
          },
        },
      });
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
      await repositories.mintQuoteRepository.upsertMintQuote(quote);

      const full = {
        ...base,
        expiry: initial.expiry,
        pubkey,
        ...(method === 'bolt11' ? { amount: 10 } : method === 'bolt12' ? { amount: null } : {}),
      };
      const paid = { ...full, amount_paid: 10, amount_issued: 0, updated_at: 100 };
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
        manager = await initializeCoco({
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
        const events: MintQuote[] = [];
        manager.on('mint-quote:updated', ({ quote }) => {
          events.push(quote);
        });
        const callbacks: MintMethodQuoteSnapshot[] = [];
        const { subId } = await manager.subscriptions.subscribe(
          mintUrl,
          `${method}_mint_quote`,
          [identity.quoteId],
          (payload) => {
            callbacks.push(payload);
          },
        );
        releasePoll.resolve();
        await waitFor(() => callbacks.length > 0, 2000);
        expect(callbacks[0]?.amount_paid).toBeInstanceOf(Amount);
        expect(callbacks[0]?.amount_issued).toBeInstanceOf(Amount);
        socket.notify(subId, { ...paid, unit: 'SAT', amount_paid: '10', expiry: paid.expiry ?? 0 });
        socket.notify(subId, {
          ...paid,
          expiry: paid.expiry ?? 0,
          updated_at: 101,
          state: 'UNPAID',
        });
        expect(callbacks.map((p) => p.updated_at)).toEqual([100, 100, 101]);
        expect(callbacks[2]?.amount_paid).toBeInstanceOf(Amount);
        expect(callbacks[2]?.amount_issued).toBeInstanceOf(Amount);
        expect(events.map((q) => q.remoteUpdatedAt)).toEqual([100]);
        const latest = callbacks[2]!;
        if (latest.method === 'bolt11') {
          expect(latest).toMatchObject({ amount: Amount.from(10), state: 'PAID' });
        } else if (latest.method === 'bolt12') {
          expect(latest).toMatchObject({ amount: null });
        }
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
