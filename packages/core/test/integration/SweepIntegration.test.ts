import { Amount, sumProofs } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { Repositories } from '../../repositories/index.ts';
import { initializeCoco, type Manager } from '../../Manager.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { restoreStore } from '../fixtures/RestoreStore.ts';

const mintUrl = process.env.MINT_URL ?? 'http://localhost:3338';
// scripts/test-integration.sh uses 100ppk normally and zero fees with --custom-unit.
const expectedFee = Amount.from(process.env.CUSTOM_UNIT ? 0 : 1);
const expectedReceived = Amount.from(process.env.CUSTOM_UNIT ? 64 : 63);
const sessions: Manager[] = [];
const config = {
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
  // Sweeps are request-heavy; the default limit would queue them behind each other.
  requestRateLimit: { disabled: true },
};

async function session(seed: Uint8Array, repo: Repositories = new MemoryRepositories()) {
  await repo.init();
  const coco = await initializeCoco({ repo, seedGetter: async () => seed, ...config });
  sessions.push(coco);
  return coco;
}

async function fund(coco: Manager, unit = 'sat', amount = 64) {
  await coco.mint.addMint(mintUrl, { trusted: true });
  const quote = await coco.quotes.mint.create({
    mintUrl,
    amount: { amount: Amount.from(amount), unit },
    method: 'bolt11',
  });
  const operation = await coco.ops.mint.prepare({
    quote: { mintUrl, method: 'bolt11', quoteId: quote.quoteId },
    amount: Amount.from(amount),
  });
  let result = await coco.ops.mint.execute(operation.id);
  for (let attempt = 0; result.state !== 'finalized' && attempt < 30; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    result = await coco.ops.mint.refresh(operation.id);
    if (result.state === 'pending') result = await coco.ops.mint.execute(operation.id);
  }
  expect(result.state).toBe('finalized');
}

afterEach(async () => {
  for (const coco of sessions.splice(0)) await coco.dispose();
});

describe('wallet.sweep with real Receive and storage', () => {
  it('transfers source value through an ordinary Receive with fees and history', async () => {
    const sourceSeed = crypto.getRandomValues(new Uint8Array(64));
    const source = await session(sourceSeed);
    const destination = await session(crypto.getRandomValues(new Uint8Array(64)));
    await fund(source);

    const report = await destination.wallet.sweep(mintUrl, sourceSeed, { units: ['sat'] });
    const transferred = report.keysets.find((result) => result.status === 'transferred');
    expect(transferred).toMatchObject({
      unit: 'sat',
      received: expectedReceived,
      fee: expectedFee,
    });
    expect(transferred?.receiveOperationId).toBeString();
    const operation = await destination.ops.receive.get(transferred!.receiveOperationId);
    expect(operation?.state).toBe('finalized');
    expect((await destination.wallet.balances.total()).total).toEqual(expectedReceived);
    expect(await destination.history.getPaginatedHistory()).toContainEqual(
      expect.objectContaining({
        type: 'receive',
        operationId: transferred!.receiveOperationId,
      }),
    );

    const repeated = await destination.wallet.sweep(mintUrl, sourceSeed, { units: ['sat'] });
    expect(repeated.keysets.every((result) => result.status === 'noop')).toBe(true);
    expect((await destination.wallet.balances.total()).total).toEqual(expectedReceived);
  }, 30000);
  it('recovers an accepted exchange after reopening persistent Wallet storage without duplicate credit', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'coco-sweep-'));
    const filename = join(directory, 'wallet.sqlite');
    let database: Database | undefined;
    let destination: Manager | undefined;
    try {
      const sourceSeed = crypto.getRandomValues(new Uint8Array(64));
      const destinationSeed = crypto.getRandomValues(new Uint8Array(64));
      const source = await session(sourceSeed);
      await fund(source);
      database = new Database(filename);
      const repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
      destination = await session(destinationSeed, repo);
      // Fail only local proof persistence, after the real mint has signed the
      // destination outputs. The durable Receive and its output plan stay real.
      database.exec(
        "CREATE TRIGGER interrupt_sweep BEFORE INSERT ON coco_cashu_proofs BEGIN SELECT RAISE(ABORT, 'settlement interrupted'); END",
      );
      const report = await destination.wallet.sweep(mintUrl, sourceSeed, { units: ['sat'] });
      const unresolved = report.keysets.find((result) => result.status === 'unresolved');
      expect(unresolved?.receiveOperationId).toBeString();
      const operationId = unresolved!.receiveOperationId;
      expect((await destination.ops.receive.get(operationId))?.state).toBe('executing');
      expect((await destination.wallet.balances.total()).total).toEqual(Amount.zero());
      await destination.dispose();
      sessions.splice(sessions.indexOf(destination), 1);
      destination = undefined;
      database.close();

      database = new Database(filename);
      database.exec('DROP TRIGGER interrupt_sweep');
      destination = await session(
        destinationSeed,
        new SqlStorageRepositories({ database: new SqliteDb({ database }) }),
      );
      expect((await destination.ops.receive.get(operationId))?.state).toBe('finalized');
      expect((await destination.wallet.balances.total()).total).toEqual(expectedReceived);
      await destination.ops.receive.recovery.run();
      expect((await destination.wallet.balances.total()).total).toEqual(expectedReceived);
      const history = await destination.history.getPaginatedHistory();
      expect(history.filter((entry) => entry.operationId === operationId)).toHaveLength(1);
    } finally {
      if (destination) {
        await destination.dispose();
        sessions.splice(sessions.indexOf(destination), 1);
      }
      database?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  it.skipIf(!process.env.CUSTOM_UNIT)(
    'keeps custom units separate and honors the unit filter',
    async () => {
      const customUnit = process.env.CUSTOM_UNIT!;
      const sourceSeed = crypto.getRandomValues(new Uint8Array(64));
      const source = await session(sourceSeed);
      const destination = await session(crypto.getRandomValues(new Uint8Array(64)));
      await fund(source, 'sat');
      await fund(source, customUnit);

      const filtered = await destination.wallet.sweep(mintUrl, sourceSeed, {
        units: [customUnit.toUpperCase()],
      });
      expect(filtered.keysets.length).toBeGreaterThan(0);
      expect(filtered.keysets.every((result) => result.unit === customUnit)).toBe(true);
      expect((await destination.wallet.balances.byUnit())[customUnit]?.total).toEqual(
        Amount.from(64),
      );
      expect((await destination.wallet.balances.byUnit()).sat?.total ?? Amount.zero()).toEqual(
        Amount.zero(),
      );

      const report = await destination.wallet.sweep(mintUrl, sourceSeed);
      expect(report.keysets).toContainEqual(
        expect.objectContaining({ unit: 'sat', status: 'transferred', received: Amount.from(64) }),
      );
      expect(report.keysets).toContainEqual(
        expect.objectContaining({ unit: customUnit, status: 'noop' }),
      );
      const balances = await destination.wallet.balances.byUnit();
      expect(balances.sat?.total).toEqual(Amount.from(64));
      expect(balances[customUnit]?.total).toEqual(Amount.from(64));
    },
    60000,
  );
});

if (!process.env.CUSTOM_UNIT && (process.env.MINT_PROFILE ?? 'legacy') === 'legacy') {
  describe.each(['memory', 'sqlite'] as const)(
    'wallet.restore with a split Send on %s',
    (adapter) => {
      it.each(['Restore first', 'Send recovery first'])(
        'keeps the outgoing token out of the balance after a lost response (%s)',
        async (order) => {
          const store = restoreStore(adapter);
          const seed = crypto.getRandomValues(new Uint8Array(64));
          const original = globalThis.fetch;
          try {
            const coco = await session(seed, await store.open());
            await fund(coco, 'sat', 8);
            const prepared = await coco.ops.send.prepare({ mintUrl, amount: 5, forceSwap: true });
            expect(prepared.inputAmount.toNumber()).toBe(8);
            expect(prepared.fee.toNumber()).toBe(1);

            let swaps = 0;
            let offline = false;
            globalThis.fetch = (async (input, init) => {
              const url = input instanceof Request ? input.url : String(input);
              if (offline && url.startsWith(mintUrl)) throw new Error('offline');
              const response = await original(input, init);
              if (url === mintUrl + '/v1/swap' && response.ok && ++swaps === 1) {
                await response.arrayBuffer();
                offline = true;
                throw new Error('lost accepted Send response');
              }
              return response;
            }) as typeof fetch;
            await expect(coco.ops.send.execute(prepared)).rejects.toThrow();
            offline = false;
            expect(swaps).toBe(1);
            expect((await coco.ops.send.get(prepared.id))?.state).toBe('executing');
            if (order === 'Restore first') {
              await coco.wallet.restore(mintUrl);
              await coco.wallet.restore(mintUrl);
            }
            expect(await coco.wallet.balances.total()).toMatchObject({
              spendable: Amount.zero(),
              reserved: Amount.from(8),
              total: Amount.from(8),
            });

            // initializeCoco runs Send recovery on startup.
            await coco.dispose();
            sessions.splice(sessions.indexOf(coco), 1);
            const restart = await session(seed, await store.open());
            const pending = await restart.ops.send.get(prepared.id);
            if (pending?.state !== 'pending' || !pending.token)
              throw new Error('Expected pending token');
            expect(sumProofs(pending.token.proofs).toNumber()).toBe(5);
            for (let i = 0; i < 2; i++) {
              await restart.wallet.restore(mintUrl);
              await restart.ops.send.recovery.run();
              expect(await restart.wallet.balances.total()).toMatchObject({
                spendable: Amount.from(2),
                reserved: Amount.zero(),
                total: Amount.from(2),
              });
              expect(await restart.ops.send.get(prepared.id)).toEqual(pending);
            }
            expect(swaps).toBe(1);
          } finally {
            globalThis.fetch = original;
            for (const coco of sessions.splice(0)) await coco.dispose();
            store.close();
          }
        },
        60_000,
      );
    },
  );
}
