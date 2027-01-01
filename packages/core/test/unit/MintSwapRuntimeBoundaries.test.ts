import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { Amount, RateLimitError, Wallet, type MintQuoteBolt11Response } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { MintSwapChildOperationError } from '../../operations/mintSwap/MintSwapErrors.ts';
import { MintSwapInvariantError } from '../../operations/mintSwap/MintSwapErrors.ts';
import { flagMintSwapAttention } from '../../operations/mintSwap/MintSwapTransitions.ts';
import { MintService } from '../../services/MintService.ts';
import { beginMeltExecution } from '../../operations/melt/MeltTransitions.ts';
import { reserveMintQuoteForExecution } from '../../operations/mint/MintTransitions.ts';
import { MintOperationService } from '../../operations/mint/MintOperationService.ts';
import { MeltOperationService } from '../../operations/melt/MeltOperationService.ts';
import { initializeCoco, Manager, type CocoConfig } from '../../Manager.ts';
import type { Repositories } from '../../repositories/index.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { SubscriptionManager } from '../../infra/SubscriptionManager.ts';
import type { QuoteLifecycle } from '../../quotes/QuoteLifecycle.ts';
import type { MintSwapOperation } from '../../operations/mintSwap/MintSwapOperation.ts';
import type { MintSwapOperationService } from '../../operations/mintSwap/MintSwapOperationService.ts';
import type { WalletService } from '../../services/WalletService.ts';
import type { Logger } from '../../logging/Logger.ts';
import { ControlledSocket } from '../fixtures/ControlledSocket.ts';
import { deferred, mintSwapRuntimeConfig } from '../fixtures/MintSwapRuntime.ts';
import {
  mintSwapFixture,
  outputProofs,
  pubkey,
  invoice,
} from '../../../adapter-tests/src/internal/mintSwap/fixture.ts';

// Exercise the real Manager, workflows, handlers, wallets and watchers. Only protocol I/O is stubbed.
type Runtime = {
  meltOperationService: MeltOperationService;
  mintOperationService: MintOperationService;
  mintAdapter: MintAdapter;
  mintService: MintService;
  quoteLifecycle: QuoteLifecycle;
  walletService: WalletService;
  mintSwapOperationService: MintSwapOperationService;
  createSubscriptionManager(): SubscriptionManager;
};

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Runtime did not settle')), 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

/**
 * Counts ordinary background work that skipped a matching target because its parent was active.
 * The returned function resolves once that many skips have happened.
 */
function observeSkips<T>(
  service: { canResolve(target: T): Promise<boolean> },
  matches: (target: T) => boolean,
): (count: number) => Promise<void> {
  let skips = 0;
  const waiters: { count: number; resolve: () => void }[] = [];
  const canResolve = service.canResolve;
  spyOn(service, 'canResolve').mockImplementation(async function (this: unknown, target: T) {
    const allowed = await canResolve.call(this, target);
    if (!allowed && matches(target)) {
      skips++;
      for (const waiter of waiters) if (waiter.count <= skips) waiter.resolve();
    }
    return allowed;
  });
  return (count) => {
    const reached = deferred();
    waiters.push({ count, resolve: reached.resolve });
    if (skips >= count) reached.resolve();
    return reached.promise;
  };
}

describe('Mint Swap real runtime boundaries', () => {
  const managers: Manager[] = [];
  beforeEach(() => {
    spyOn(Date, 'now').mockReturnValue(10_000);
  });
  afterEach(async () => {
    for (const manager of managers.splice(0)) await within(manager.dispose());
    mock.restore();
  });

  async function setup({
    logger,
    prepared = true,
    repo = new MemoryRepositories(),
    initialize = true,
    ...selection
  }: Pick<CocoConfig, 'watchers' | 'processors' | 'subscriptions'> & {
    logger?: Logger;
    prepared?: boolean;
    repo?: Repositories;
    initialize?: boolean;
  } = {}) {
    const fixture = await mintSwapFixture(repo, { initialize });
    fixture.preparation.seed = new Uint8Array(64).fill(2);
    const prepareAfterInitialization =
      prepared &&
      !!selection.processors?.mintSwapOperationProcessor &&
      !selection.processors.mintSwapOperationProcessor.disabled;
    if (prepared && !prepareAfterInitialization) {
      await fixture.create();
      await fixture.prepare();
    }
    let sourceState: 'PENDING' | 'PAID' | 'UNPAID' = 'UNPAID';
    let destinationState: 'UNPAID' | 'PAID' | 'ISSUED' = 'UNPAID';
    const sourceResponse = (quoteId = 'source-quote') => ({
      quote: quoteId,
      method: 'bolt11' as const,
      request: invoice,
      amount: Amount.from(8),
      unit: 'sat',
      fee_reserve: Amount.zero(),
      expiry: 100_000,
      state: sourceState,
      change: [],
      payment_preimage: null,
    });
    const destinationResponse = (quoteId = 'destination-quote'): MintQuoteBolt11Response => ({
      quote: quoteId,
      request: invoice,
      amount: Amount.from(8),
      unit: 'sat',
      expiry: 100_000,
      pubkey,
      method: 'bolt11',
      state: destinationState,
      amount_paid: Amount.from(destinationState === 'UNPAID' ? 0 : 8),
      amount_issued: Amount.from(destinationState === 'ISSUED' ? 8 : 0),
      updated_at: null,
    });
    const sourceCheck = spyOn(MintAdapter.prototype, 'checkMeltQuote').mockImplementation(
      async (_mintUrl, quoteId) => sourceResponse(quoteId),
    );
    const destinationCheck = spyOn(MintAdapter.prototype, 'checkMintQuote').mockImplementation(
      (async (_mintUrl: string, _method: string, quoteId: string) =>
        destinationResponse(quoteId)) as MintAdapter['checkMintQuote'],
    );
    const melt = spyOn(MintAdapter.prototype, 'customMeltBolt11').mockImplementation(
      async (_mintUrl, _proofs, _outputs, quoteId) => sourceResponse(quoteId),
    );
    const issuance = spyOn(Wallet.prototype, 'mintProofs').mockImplementation(
      async (_method, _amount, quote) => {
        const quoteId = quote.quote;
        const children = await repo.mintOperationRepository.getByQuoteId(
          fixture.parent.destinationMintUrl,
          'bolt11',
          String(quoteId),
        );
        const child = children.find((candidate) => candidate.state === 'executing');
        if (!child) throw new Error('Missing executing child');
        destinationState = 'ISSUED';
        return outputProofs(child.outputData);
      },
    );
    const pollingOnly = spyOn(
      Manager.prototype as unknown as Runtime,
      'createSubscriptionManager',
    ).mockImplementation(function (this: Runtime) {
      return new SubscriptionManager({
        mintAdapter: this.mintAdapter,
        mintQuoteBatchCapabilities: this.mintService,
        options: {
          fastPollingIntervalMs: selection.subscriptions?.fastPollingIntervalMs ?? 60_000,
        },
      });
    });
    if (!initialize) {
      sourceState = 'PAID';
      destinationState = 'PAID';
    }
    sourceCheck.mockClear();
    destinationCheck.mockClear();
    melt.mockClear();
    issuance.mockClear();
    const manager = await initializeCoco({
      repo,
      seedGetter: async () => new Uint8Array(64).fill(2),
      logger,
      ...mintSwapRuntimeConfig,
      processors: {
        ...mintSwapRuntimeConfig.processors,
        mintSwapOperationProcessor: { disabled: true },
        ...selection.processors,
      },
      watchers: {
        ...mintSwapRuntimeConfig.watchers,
        ...(selection.watchers?.mintOperationWatcher
          ? {
              mintOperationWatcher: {
                watchExistingPendingOnStart: false,
                watchExistingPendingQuotesOnStart: false,
                ...selection.watchers.mintOperationWatcher,
              },
            }
          : {}),
        ...(selection.watchers?.meltQuoteWatcher
          ? {
              meltQuoteWatcher: {
                watchExistingPendingQuotesOnStart: false,
                ...selection.watchers.meltQuoteWatcher,
              },
            }
          : {}),
      },
    });
    sourceState = 'PAID';
    destinationState = 'PAID';
    if (prepareAfterInitialization) {
      await fixture.create();
      await fixture.prepare();
    }
    managers.push(manager);
    return {
      manager,
      restoreTransport: () => pollingOnly.mockRestore(),
      runtime: manager as unknown as Runtime,
      repo,
      fixture,
      issuance,
      melt,
      sourceCheck,
      destinationCheck,
      sourceResponse,
      destinationResponse,
      setSourceState: (state: typeof sourceState) => {
        sourceState = state;
      },
      setDestinationState: (state: typeof destinationState) => {
        destinationState = state;
      },
    };
  }

  it('rejects startup and the pending pass when active parents cannot be enumerated', async () => {
    const { repo, manager, runtime } = await setup();
    const failure = new Error('Active swaps unavailable');
    repo.mintSwap.operationRepository.listActive = async () => {
      throw failure;
    };
    await expect(runtime.mintSwapOperationService.reconcileDuePending()).rejects.toBe(failure);
    await manager.dispose();
    await expect(setup({ repo, prepared: false, initialize: false })).rejects.toMatchObject({
      name: 'CocoInitializationError',
      cleanupState: 'confirmed',
      cause: failure,
    });
  });

  it('stops source repair at normal pending without postponing the next check', async () => {
    const env = await setup();
    env.melt.mockRejectedValueOnce(new Error('Payment response lost'));
    await env.manager.ops.mintSwap.execute('swap');
    spyOn(Date, 'now').mockReturnValue(30_000);
    env.setSourceState('PENDING');
    await env.runtime.mintSwapOperationService.repairDue();
    expect((await env.manager.ops.melt.get('source-child'))?.state).toBe('pending');
    expect(env.sourceCheck).toHaveBeenCalledTimes(1);
    expect(env.destinationCheck).not.toHaveBeenCalled();
    env.setSourceState('PAID');
    await env.runtime.mintSwapOperationService.reconcileDuePending();
    expect(env.sourceCheck).toHaveBeenCalledTimes(2);
    expect(env.melt).toHaveBeenCalledTimes(1);
    expect(env.issuance).toHaveBeenCalledTimes(1);
  });

  it('backs off an ambiguous destination repair before the pending pass can retry it', async () => {
    const { manager, runtime, issuance, destinationCheck } = await setup();
    issuance.mockRejectedValue(new Error('Issuance result lost'));
    const interrupted = await manager.ops.mintSwap.execute('swap');
    spyOn(Date, 'now').mockReturnValue(30_000);
    await runtime.mintSwapOperationService.repairDue();
    const deferred = await manager.ops.mintSwap.get('swap');
    expect(deferred?.retry.attemptCount).toBe(interrupted.retry.attemptCount + 1);
    expect(deferred?.retry.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(deferred?.retry.lastError?.category).toBe('ambiguous');
    await runtime.mintSwapOperationService.reconcileDuePending();
    expect(await manager.ops.mintSwap.get('swap')).toEqual(deferred);
    expect((await manager.ops.mint.get('destination-child'))?.state).toBe('executing');
    expect(destinationCheck).toHaveBeenCalledTimes(2);
    expect(issuance).toHaveBeenCalledTimes(2);
  });

  for (const phase of ['startup', 'runtime'] as const) {
    for (const setupOutcome of ['blocked', 'failed'] as const) {
      it(`advances cached parent evidence at ${phase} while destination observation setup is ${setupOutcome}`, async () => {
        const env = await setup();
        let { manager } = env;
        const { runtime, fixture, repo, sourceCheck, destinationCheck, issuance } = env;
        env.setSourceState('PENDING');
        await manager.ops.mintSwap.execute('swap');
        await runtime.mintSwapOperationService.reconcileInBackground('swap');
        const pending = (await manager.ops.mintSwap.get('swap'))!;
        expect(pending.state).toBe('source_pending');
        expect(pending.retry.nextAttemptAt).toBeGreaterThan(Date.now());
        env.setSourceState('PAID');
        await runtime.quoteLifecycle.recordMeltQuoteObservation(
          meltQuoteFromBolt11Response(fixture.parent.sourceMintUrl, env.sourceResponse()),
        );
        await runtime.quoteLifecycle.recordMintQuoteSnapshot(
          fixture.parent.destinationMintUrl,
          'bolt11',
          env.destinationResponse(),
        );
        const entered = deferred();
        const release = deferred();
        const unsubscribed = mock(() => {});
        const progressed = deferred();
        // A wire delay does not delay local subscription acquisition. Hold the public
        // subscription promise and retain the real subscription's cleanup.
        const subscribe = SubscriptionManager.prototype.subscribe;

        try {
          await manager.dispose();
          sourceCheck.mockClear();
          destinationCheck.mockClear();
          if (phase === 'startup') spyOn(Date, 'now').mockReturnValue(30_000);
          spyOn(SubscriptionManager.prototype, 'subscribe').mockImplementation(async function (
            this: SubscriptionManager,
            ...args
          ) {
            entered.resolve();
            await release.promise;
            if (setupOutcome === 'failed') throw new Error('Observation setup unavailable');
            const subscription = await subscribe.bind(this)(...args);
            return {
              ...subscription,
              unsubscribe: async () => {
                await subscription.unsubscribe();
                unsubscribed();
              },
            };
          });
          manager = await within(
            initializeCoco({
              repo,
              seedGetter: async () => new Uint8Array(64).fill(2),
              ...mintSwapRuntimeConfig,
              watchers: {
                ...mintSwapRuntimeConfig.watchers,
                mintOperationWatcher: {
                  watchExistingPendingOnStart: false,
                  watchExistingPendingQuotesOnStart: false,
                },
              },
              processors: {
                ...mintSwapRuntimeConfig.processors,
                mintSwapOperationProcessor: { processIntervalMs: 5 },
              },
              plugins: [
                {
                  name: 'observe-startup',
                  onReady: (ctx) => {
                    ctx.on('mint-swap:updated', ({ state }) => {
                      if (state === 'destination_pending') progressed.resolve();
                    });
                  },
                },
              ],
            }),
          );
          managers.push(manager);
          await within(entered.promise);
          if (phase === 'runtime') expect(await manager.ops.mintSwap.get('swap')).toEqual(pending);
          if (setupOutcome === 'failed') {
            release.resolve();
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          spyOn(Date, 'now').mockReturnValue(30_000);
          await within(progressed.promise);
          expect((await repo.meltOperationRepository.getById('source-child'))?.state).toBe(
            'finalized',
          );
          expect((await repo.mintOperationRepository.getById('destination-child'))?.state).toBe(
            'finalized',
          );
          expect(issuance).toHaveBeenCalledTimes(1);
          expect(sourceCheck).not.toHaveBeenCalled();
          expect(destinationCheck).not.toHaveBeenCalled();
          let stopped = false;
          const stopping = manager.dispose().then(() => {
            stopped = true;
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (setupOutcome === 'blocked') expect(stopped).toBe(false);
          release.resolve();
          await within(stopping);
          if (setupOutcome === 'blocked') expect(unsubscribed).toHaveBeenCalledTimes(1);
        } finally {
          release.resolve();
          await manager.dispose();
        }
      });
    }
  }

  it('advances a parent past another parent whose destination observation setup is blocked', async () => {
    const env = await setup({
      watchers: {
        mintOperationWatcher: {
          watchExistingPendingOnStart: false,
          watchExistingPendingQuotesOnStart: false,
        },
      },
      processors: { mintSwapOperationProcessor: { processIntervalMs: 5 } },
    });
    const { manager, repo } = env;
    // 'swap' sorts first, so a scan that awaited its setup would never reach 'swap-b'.
    const other = await mintSwapFixture(repo, { suffix: '-b' });
    other.preparation.seed = new Uint8Array(64).fill(2);
    await other.create();
    await other.prepare();
    env.setSourceState('PENDING');
    await manager.ops.mintSwap.execute('swap');
    await manager.ops.mintSwap.execute('swap-b');
    env.setSourceState('PAID');
    await manager.quotes.melt.refresh({
      mintUrl: other.parent.sourceMintUrl,
      quoteId: 'source-quote-b',
    });
    await manager.quotes.mint.refresh({
      mintUrl: other.parent.destinationMintUrl,
      quoteId: 'destination-quote-b',
    });
    env.sourceCheck.mockClear();

    // SubscriptionManager.subscribe resolves without a mint acknowledgement, so no transport fake
    // can hold acquisition open. Only the blocked quote is gated; every other call stays real.
    const entered = deferred();
    const release = deferred();
    const subscribe = manager.subscriptions.subscribe.bind(manager.subscriptions);
    spyOn(manager.subscriptions, 'subscribe').mockImplementation((async (
      ...args: Parameters<typeof subscribe>
    ) => {
      if (args[2].includes('destination-quote')) {
        entered.resolve();
        await release.promise;
      }
      return subscribe(...args);
    }) as typeof subscribe);
    const progressed = deferred();
    manager.on('mint-swap:updated', ({ operationId, state }) => {
      if (operationId === 'swap-b' && state === 'destination_pending') progressed.resolve();
    });
    try {
      spyOn(Date, 'now').mockReturnValue(30_000);
      await within(entered.promise);
      await within(progressed.promise);
      expect((await repo.meltOperationRepository.getById('source-child-b'))?.state).toBe(
        'finalized',
      );
      expect(env.sourceCheck).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await manager.dispose();
    }
  });

  describe('startup across a session restart', () => {
    const directories: string[] = [];
    const databases: Database[] = [];

    afterEach(async () => {
      for (const manager of managers.splice(0)) await within(manager.dispose());
      for (const database of databases.splice(0)) database.close();
      for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    function openStore(path: string) {
      const database = new Database(path);
      databases.push(database);
      return new SqlStorageRepositories({ database: new SqliteDb({ database }) });
    }

    it('waits for the same late recovery subscription across overlapping revocations', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'mint-swap-untrust-'));
      directories.push(directory);
      const { manager, destinationMintUrl, sockets } = await startSwapWithSockets(
        openStore(join(directory, 'wallet.sqlite')),
      );
      const { entered, release } = holdSubscriptionHandle(manager);
      const completed: string[] = [];
      const revoke = (id: string) =>
        manager.mint.untrustMint(destinationMintUrl).then(() => completed.push(id));
      const first = revoke('first');
      const second = revoke('second');
      try {
        await within(entered.promise);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(completed).toEqual([]);
      } finally {
        release.resolve();
        await within(Promise.all([first, second]));
        await manager.dispose();
      }
      expect(sockets.get(destinationMintUrl)).toHaveLength(2);
    });

    for (const storage of ['Memory', 'SQLite'] as const) {
      describe(storage, () => {
        async function restart(
          persist: (env: Awaited<ReturnType<typeof setup>>) => Promise<void>,
          processorEnabled = false,
        ) {
          let path: string | undefined;
          if (storage === 'SQLite') {
            const directory = mkdtempSync(join(tmpdir(), 'mint-swap-startup-'));
            directories.push(directory);
            path = join(directory, 'wallet.sqlite');
          }
          const before = await setup({ repo: path ? openStore(path) : new MemoryRepositories() });
          await persist(before);
          const original = await before.manager.ops.mintSwap.get('swap');
          await within(before.manager.dispose());
          if (path) databases.pop()!.close();

          spyOn(Date, 'now').mockReturnValue(30_000);
          const after = await setup({
            prepared: false,
            repo: path ? openStore(path) : before.repo,
            initialize: false,
            processors: {
              mintSwapOperationProcessor: {
                disabled: !processorEnabled,
                processIntervalMs: 60_000,
              },
            },
          });
          expect(after.melt).not.toHaveBeenCalled();
          return { ...after, original };
        }

        for (const enabled of [false, true]) {
          it(`repairs one interrupted source and leaves issuance to the processor (enabled=${enabled})`, async () => {
            const env = await restart(async ({ manager, melt, fixture }) => {
              melt.mockRejectedValueOnce(new Error('Payment response lost'));
              await manager.ops.mintSwap.execute('swap');
              expect((await manager.ops.melt.get('source-child'))?.state).toBe('executing');
              await manager.quotes.mint.refresh(fixture.parent.destinationQuote);
            }, enabled);
            const { manager, sourceCheck, destinationCheck, issuance } = env;
            expect(sourceCheck).toHaveBeenCalledTimes(1);
            expect(destinationCheck).not.toHaveBeenCalled();
            expect((await manager.ops.melt.get('source-child'))?.state).toBe('finalized');
            expect((await manager.ops.mintSwap.get('swap'))?.state).toBe(
              enabled ? 'destination_pending' : 'destination_funded',
            );
            expect((await manager.ops.mint.get('destination-child'))?.state).toBe(
              enabled ? 'finalized' : 'pending',
            );
            expect(issuance).toHaveBeenCalledTimes(enabled ? 1 : 0);
          });

          it(`repairs the exact authorized destination once (processor enabled=${enabled})`, async () => {
            let outputs: Parameters<Wallet['mintProofs']>[4];
            const env = await restart(async ({ manager, issuance }) => {
              issuance.mockRejectedValueOnce(new Error('Issuance result lost'));
              await manager.ops.mintSwap.execute('swap');
              expect((await manager.ops.mint.get('destination-child'))?.state).toBe('executing');
              outputs = issuance.mock.calls[0]![4];
              expect(outputs?.type).toBe('custom');
            }, enabled);
            expect(env.sourceCheck).not.toHaveBeenCalled();
            expect(env.destinationCheck).toHaveBeenCalledTimes(1);
            expect(env.issuance).toHaveBeenCalledTimes(1);
            expect(env.issuance.mock.calls[0]![4]).toEqual(outputs);
            expect((await env.manager.ops.mint.get('destination-child'))?.state).toBe('finalized');
          });
        }

        for (const waiting of [
          'source_pending',
          'destination_funded',
          'destination_pending',
        ] as const) {
          it(`leaves ${waiting} due for the full pass without polling or rescheduling`, async () => {
            const env = await restart(async (before) => {
              if (waiting === 'source_pending') before.setSourceState('PENDING');
              if (waiting === 'destination_funded') before.setDestinationState('UNPAID');
              await before.manager.ops.mintSwap.execute('swap');
              if (waiting === 'destination_funded') {
                await before.manager.mint.untrustMint(before.fixture.parent.destinationMintUrl);
              }
            });
            const { manager, original, runtime, sourceCheck, destinationCheck, issuance } = env;
            expect(original?.state).toBe(waiting);
            expect(await manager.ops.mintSwap.get('swap')).toEqual(original);
            expect(sourceCheck).not.toHaveBeenCalled();
            expect(destinationCheck).not.toHaveBeenCalled();
            expect(issuance).not.toHaveBeenCalled();

            if (waiting === 'destination_pending') env.setDestinationState('ISSUED');
            await runtime.mintSwapOperationService.reconcileDuePending();
            expect(sourceCheck).toHaveBeenCalledTimes(waiting === 'source_pending' ? 1 : 0);
            expect(destinationCheck).toHaveBeenCalledTimes(1);
            expect(issuance).toHaveBeenCalledTimes(waiting === 'destination_pending' ? 0 : 1);
            expect(env.melt).not.toHaveBeenCalled();
            expect((await manager.ops.mintSwap.get('swap'))?.state).toBe(
              waiting === 'destination_pending' ? 'completed' : 'destination_pending',
            );
            expect((await manager.ops.mint.get('destination-child'))?.state).toBe('finalized');
          });
        }

        it('honors future retry deadlines in both passes while targeted refresh acts immediately', async () => {
          const env = await restart(async ({ manager, melt }) => {
            melt.mockRejectedValueOnce(new RateLimitError('rate limited', 120_000));
            await manager.ops.mintSwap.execute('swap');
          });
          expect(env.original?.retry.nextAttemptAt).toBeGreaterThan(Date.now());
          await env.runtime.mintSwapOperationService.reconcileDuePending();
          expect(await env.manager.ops.mintSwap.get('swap')).toEqual(env.original);
          expect(env.sourceCheck).not.toHaveBeenCalled();
          expect(env.destinationCheck).not.toHaveBeenCalled();
          expect((await env.manager.ops.mintSwap.refresh('swap')).state).toBe(
            'destination_pending',
          );
          expect(env.sourceCheck).toHaveBeenCalledTimes(1);
          expect(env.issuance).toHaveBeenCalledTimes(1);
          expect(env.melt).not.toHaveBeenCalled();
        });

        it('uses cached source settlement without polling an unobserved destination', async () => {
          const env = await restart(async (before) => {
            before.setSourceState('PENDING');
            await before.manager.ops.mintSwap.execute('swap');
            before.setSourceState('PAID');
            await before.manager.quotes.melt.refresh(before.fixture.parent.sourceQuote);
          }, true);
          expect((await env.manager.ops.mintSwap.get('swap'))?.state).toBe('destination_funded');
          expect(env.sourceCheck).not.toHaveBeenCalled();
          expect(env.destinationCheck).not.toHaveBeenCalled();
          expect(env.issuance).not.toHaveBeenCalled();
        });

        it('issues a funded destination from cached accounting without another quote check', async () => {
          const env = await restart(async (before) => {
            before.setDestinationState('UNPAID');
            await before.manager.ops.mintSwap.execute('swap');
            before.setDestinationState('PAID');
            await before.manager.quotes.mint.refresh(before.fixture.parent.destinationQuote);
          }, true);
          expect(env.sourceCheck).not.toHaveBeenCalled();
          expect(env.destinationCheck).not.toHaveBeenCalled();
          expect(env.issuance).toHaveBeenCalledTimes(1);
          expect((await env.manager.ops.mint.get('destination-child'))?.state).toBe('finalized');
        });

        it('adopts an executing source behind a prepared parent without paying again', async () => {
          const env = await restart(async ({ fixture }) => {
            const now = Date.now();
            await fixture.runner.run((tx) =>
              tx.perform(beginMeltExecution, { operationId: 'source-child', now }),
            );
          });
          expect(env.original?.state).toBe('prepared');
          expect((await env.manager.ops.mintSwap.get('swap'))?.state).toBe('destination_funded');
          expect(env.sourceCheck).toHaveBeenCalledTimes(1);
          expect(env.destinationCheck).not.toHaveBeenCalled();
          expect(env.issuance).not.toHaveBeenCalled();
        });

        it('repairs an executing destination behind a funded parent', async () => {
          const env = await restart(async (before) => {
            before.setDestinationState('UNPAID');
            await before.manager.ops.mintSwap.execute('swap');
            before.setDestinationState('PAID');
            await before.manager.quotes.mint.refresh(before.fixture.parent.destinationQuote);
            const now = Date.now();
            await before.fixture.runner.run((tx) =>
              tx.perform(reserveMintQuoteForExecution, { operationId: 'destination-child', now }),
            );
          });
          expect(env.original?.state).toBe('destination_funded');
          expect(env.destinationCheck).toHaveBeenCalledTimes(1);
          expect(env.issuance).toHaveBeenCalledTimes(1);
          expect((await env.manager.ops.mint.get('destination-child'))?.state).toBe('finalized');
        });
      });
    }
  });

  it('rejects ordinary child commands and quote claims while preserving reads and parent commands', async () => {
    const { manager, runtime, fixture, issuance, sourceCheck, destinationCheck } = await setup();
    const commands = [
      () => manager.ops.melt.execute('source-child'),
      () => manager.ops.melt.cancel('source-child'),
      () => manager.ops.melt.finalize('source-child'),
      () => runtime.meltOperationService.advancePendingOperation('source-child'),
      () => manager.ops.melt.prepare({ quote: fixture.parent.sourceQuote }),
      () => manager.ops.mint.execute('destination-child'),
      () => manager.ops.mint.finalize('destination-child'),
      () => manager.ops.mint.refresh('destination-child'),
      () => manager.ops.mint.checkPayment('destination-child'),
      () => manager.ops.mint.prepare({ quote: fixture.parent.destinationQuote, amount: 8 }),
      () =>
        runtime.mintOperationService.getMintQuoteClaim({
          mintUrl: 'https://destination.test/',
          method: 'bolt11',
          quoteId: 'destination-quote',
        }),
    ];
    for (const command of commands) {
      await expect(command()).rejects.toMatchObject({
        name: 'MintSwapChildOperationError',
        parentOperationId: 'swap',
      });
    }
    // Refreshing a prepared Melt has nothing to resolve, so it reads the child unchanged.
    expect((await manager.ops.melt.refresh('source-child')).state).toBe('prepared');
    expect((await manager.ops.melt.get('source-child'))?.state).toBe('prepared');
    expect((await manager.ops.mint.listPending()).map((op) => op.id)).toContain(
      'destination-child',
    );
    expect(issuance).not.toHaveBeenCalled();
    expect(sourceCheck).not.toHaveBeenCalled();
    expect(destinationCheck).not.toHaveBeenCalled();
    await manager.ops.mintSwap.execute('swap');
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('completed');
    // A stopped parent releases resolution, but never authorizes another source payment.
    await expect(
      manager.ops.melt.prepare({ quote: fixture.parent.sourceQuote }),
    ).rejects.toMatchObject({ parentOperationId: 'swap', parentStopped: true });
    expect((await manager.ops.melt.refresh('source-child')).state).toBe('finalized');
    expect((await manager.ops.mint.refresh('destination-child')).state).toBe('finalized');
    expect(
      await runtime.mintOperationService.getMintQuoteClaim({
        mintUrl: 'https://destination.test/',
        method: 'bolt11',
        quoteId: 'destination-quote',
      }),
    ).toBeUndefined();
    expect(issuance).toHaveBeenCalledTimes(1);
  });

  it('releases reserved source proofs of a stopped parent without authorizing payment', async () => {
    const { manager, repo, fixture, melt } = await setup();
    const reserved = await repo.proofRepository.getProofBySecret('https://source.test', 'original');
    expect(reserved?.usedByOperationId).toBe('source-child');
    // Contradictory canonical evidence stops the parent before source authorization.
    const quote = await repo.meltQuoteRepository.getMeltQuote(
      'https://source.test',
      'bolt11',
      'source-quote',
    );
    await repo.meltQuoteRepository.upsertMeltQuote({ ...quote!, request: 'lnbc1contradiction' });
    expect((await manager.ops.mintSwap.execute('swap')).state).toBe('needs_attention');
    expect((await manager.ops.melt.get('source-child'))?.state).toBe('prepared');
    for (const command of [
      () => manager.ops.melt.execute('source-child'),
      () => manager.ops.melt.prepare({ quote: fixture.parent.sourceQuote }),
    ]) {
      await expect(command()).rejects.toMatchObject({
        name: 'MintSwapChildOperationError',
        parentOperationId: 'swap',
        parentStopped: true,
      });
    }
    expect(melt).not.toHaveBeenCalled();
    await manager.ops.melt.cancel('source-child');
    expect((await manager.ops.melt.get('source-child'))?.state).toBe('rolled_back');
    const released = await repo.proofRepository.getProofBySecret('https://source.test', 'original');
    expect(released?.state).toBe('ready');
    expect(released?.usedByOperationId).toBeUndefined();
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('needs_attention');
    expect(melt).not.toHaveBeenCalled();
  });

  it('settles in-flight children of a stopped parent through ordinary recovery and claiming', async () => {
    const { manager, runtime, fixture, setSourceState, issuance, destinationResponse } =
      await setup({ processors: { mintOperationProcessor: { processIntervalMs: 5 } } });
    setSourceState('PENDING');
    await manager.ops.mintSwap.execute('swap');
    expect((await manager.ops.melt.get('source-child'))?.state).toBe('pending');
    // Commit the stop exactly as the coordinator's attention handler does.
    await fixture.runner.run((tx) =>
      tx.perform(flagMintSwapAttention, {
        id: 'swap',
        now: 20_000,
        error: new MintSwapInvariantError('source_settlement', 'settlement_mismatch', 'source'),
      }),
    );
    expect((await manager.ops.mintSwap.get('swap'))?.state).toBe('needs_attention');
    setSourceState('PAID');
    await manager.ops.melt.recovery.run();
    expect((await manager.ops.melt.get('source-child'))?.state).toBe('finalized');
    await runtime.quoteLifecycle.recordMintQuoteSnapshot(
      'https://destination.test',
      'bolt11',
      destinationResponse(),
    );
    await manager.waitForMintOperationProcessor();
    expect((await manager.ops.mint.get('destination-child'))?.state).toBe('finalized');
    expect(issuance).toHaveBeenCalledTimes(1);
    // The parent record keeps its diagnosis; it never resumes.
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('needs_attention');
  });

  it('keeps pending children unchanged under ordinary processors, auto claiming and generic recovery', async () => {
    const {
      manager,
      runtime,
      fixture,
      repo,
      setSourceState,
      sourceCheck,
      destinationCheck,
      issuance,
      destinationResponse,
    } = await setup({
      processors: {
        mintOperationProcessor: {},
        meltSettlementProcessor: {},
      },
    });
    setSourceState('PENDING');
    await manager.ops.mintSwap.execute('swap');
    const parent = await manager.ops.mintSwap.get('swap');
    const source = await manager.ops.melt.get('source-child');
    const destination = await manager.ops.mint.get('destination-child');
    const proof = await repo.proofRepository.getProofBySecret('https://source.test', 'original');
    sourceCheck.mockClear();
    destinationCheck.mockClear();
    setSourceState('PAID');
    // The canonical quote can still be observed while ordinary advancement is excluded.
    await runtime.quoteLifecycle.recordMintQuoteSnapshot(
      'https://destination.test',
      'bolt11',
      destinationResponse(),
    );
    await manager.ops.mint.recovery.run();
    await manager.ops.melt.recovery.run();
    await manager.waitForMintOperationProcessor();
    expect(await manager.ops.mintSwap.get('swap')).toEqual(parent);
    expect(await manager.ops.melt.get('source-child')).toEqual(source);
    expect(await manager.ops.mint.get('destination-child')).toEqual(destination);
    expect(await repo.proofRepository.getProofBySecret('https://source.test', 'original')).toEqual(
      proof,
    );
    expect(sourceCheck).not.toHaveBeenCalled();
    expect(destinationCheck).not.toHaveBeenCalled();
    expect(issuance).not.toHaveBeenCalled();
    expect(await manager.ops.mint.listByQuote(fixture.parent.destinationQuote)).toHaveLength(1);
    await manager.ops.mintSwap.refresh('swap');
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('completed');
  });

  it('resumes a settlement check skipped while the parent was active when it stops', async () => {
    const { manager, runtime, repo, setSourceState, sourceCheck } = await setup({
      processors: { meltSettlementProcessor: {} },
    });
    const skips = observeSkips(MeltOperationService.prototype, (id) => id === 'source-child');
    setSourceState('PENDING');
    await manager.ops.mintSwap.execute('swap');
    expect((await manager.ops.melt.get('source-child'))?.state).toBe('pending');
    // Let the pending child's initial check skip while the parent is still active.
    await within(skips(1));
    setSourceState('PAID');
    // PAID is observed while the parent is active, so the processor leaves the child alone.
    await runtime.quoteLifecycle.refreshMeltQuoteById({
      mintUrl: 'https://source.test',
      quoteId: 'source-quote',
    });
    await within(skips(2));
    expect((await manager.ops.melt.get('source-child'))?.state).toBe('pending');
    const finalized = deferred();
    manager.on('melt-op:finalized', ({ operationId }) => {
      if (operationId === 'source-child') finalized.resolve();
    });
    // The parent then stops on contradictory evidence; no later quote event reaches the processor.
    const destination = await repo.mintQuoteRepository.getMintQuote(
      'https://destination.test',
      'bolt11',
      'destination-quote',
    );
    if (destination?.method !== 'bolt11') throw new Error('Missing destination quote');
    await repo.mintQuoteRepository.upsertMintQuote({ ...destination, amount: Amount.from(9) });
    sourceCheck.mockClear();
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('needs_attention');
    expect(sourceCheck).not.toHaveBeenCalled();
    await within(finalized.promise);
    expect((await manager.ops.melt.get('source-child'))?.state).toBe('finalized');
  });

  it('resumes a skipped destination claim when the parent stops', async () => {
    const { manager, runtime, repo, setDestinationState, issuance, destinationResponse } =
      await setup({
        processors: {
          mintOperationProcessor: { processIntervalMs: 20 },
        },
      });
    setDestinationState('UNPAID');
    await manager.ops.mintSwap.execute('swap');
    expect((await manager.ops.mint.get('destination-child'))?.state).toBe('pending');
    setDestinationState('PAID');
    // The processor sees the paid quote while the parent is active and must leave it alone.
    const skips = observeSkips(
      MintOperationService.prototype,
      (target) => typeof target !== 'string' && target.quoteId === 'destination-quote',
    );
    await runtime.quoteLifecycle.recordMintQuoteSnapshot(
      'https://destination.test',
      'bolt11',
      destinationResponse(),
    );
    await within(skips(1));
    expect(issuance).not.toHaveBeenCalled();
    const finalized = deferred();
    manager.on('mint-op:finalized', ({ operationId }) => {
      if (operationId === 'destination-child') finalized.resolve();
    });
    const source = await repo.meltQuoteRepository.getMeltQuote(
      'https://source.test',
      'bolt11',
      'source-quote',
    );
    await repo.meltQuoteRepository.upsertMeltQuote({ ...source!, amount: Amount.from(9) });
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('needs_attention');
    await within(finalized.promise);
    expect(issuance).toHaveBeenCalledTimes(1);
  });

  it('resumes a destination quote skipped by the startup claim sweep when the parent stops', async () => {
    const { manager, runtime, repo, setDestinationState, issuance, destinationResponse } =
      await setup({
        processors: {
          mintOperationProcessor: { processIntervalMs: 20 },
        },
      });
    setDestinationState('UNPAID');
    await manager.ops.mintSwap.execute('swap');
    setDestinationState('PAID');
    await runtime.quoteLifecycle.recordMintQuoteSnapshot(
      'https://destination.test',
      'bolt11',
      destinationResponse(),
    );
    expect((await manager.ops.mint.get('destination-child'))?.state).toBe('pending');
    const skips = observeSkips(
      MintOperationService.prototype,
      (target) => typeof target !== 'string' && target.quoteId === 'destination-quote',
    );
    // Startup discovery schedules the processor's quote claim, which skips the active parent's quote.
    await within(skips(1));
    expect(issuance).not.toHaveBeenCalled();
    const finalized = deferred();
    manager.on('mint-op:finalized', ({ operationId }) => {
      if (operationId === 'destination-child') finalized.resolve();
    });
    const source = await repo.meltQuoteRepository.getMeltQuote(
      'https://source.test',
      'bolt11',
      'source-quote',
    );
    await repo.meltQuoteRepository.upsertMeltQuote({ ...source!, amount: Amount.from(9) });
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('needs_attention');
    await within(finalized.promise);
    expect(issuance).toHaveBeenCalledTimes(1);
  });

  for (const kind of ['mint', 'melt'] as const) {
    it(`rechecks the ${kind} quote's parent after preparation preflight`, async () => {
      const { manager, fixture } = await setup({ prepared: false });
      const entered = deferred();
      const release = deferred();
      const metadata = await fixture.dependencies.mintService.refreshAndCommitIfStale(
        kind === 'mint' ? fixture.parent.destinationMintUrl : fixture.parent.sourceMintUrl,
      );
      spyOn(MintService.prototype, 'refreshAndCommitIfStale').mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return metadata;
      });
      const preparing =
        kind === 'mint'
          ? manager.ops.mint.prepare({ quote: fixture.parent.destinationQuote, amount: 8 })
          : manager.ops.melt.prepare({ quote: fixture.parent.sourceQuote });
      const outcome = preparing.then(
        () => null,
        (error: unknown) => error,
      );
      await within(entered.promise);
      await fixture.create();
      release.resolve();
      expect(await outcome).toBeInstanceOf(MintSwapChildOperationError);
      expect(await manager.ops.mint.listByQuote(fixture.parent.destinationQuote)).toEqual([]);
      expect(await manager.ops.melt.listByQuote(fixture.parent.sourceQuote)).toEqual([]);
    });

    it(`refuses a parent claim after an ordinary ${kind} plan commits`, async () => {
      const { manager, fixture } = await setup({ prepared: false });
      spyOn(MintService.prototype, 'refreshAndCommitIfStale').mockImplementation(
        fixture.dependencies.mintService.refreshAndCommitIfStale,
      );
      if (kind === 'mint')
        await manager.ops.mint.prepare({ quote: fixture.parent.destinationQuote, amount: 8 });
      else await manager.ops.melt.prepare({ quote: fixture.parent.sourceQuote });
      await expect(fixture.create()).rejects.toThrow('child_conflict');
      expect(await manager.ops.mintSwap.get('swap')).toBeNull();
    });
  }

  for (const kind of ['mint', 'melt'] as const) {
    it(`drains ${kind} watcher cleanup for overlapping Manager disposal calls`, async () => {
      const env = await setup({
        watchers: { [kind === 'mint' ? 'mintOperationWatcher' : 'meltQuoteWatcher']: {} },
      });
      const { manager } = env;
      const entered = deferred();
      const release = deferred();
      const subscribe = manager.subscriptions.subscribe.bind(manager.subscriptions);
      spyOn(manager.subscriptions, 'subscribe').mockImplementation(async (...args) => {
        const subscription = await subscribe(...args);
        return {
          ...subscription,
          unsubscribe: async () => {
            entered.resolve();
            await release.promise;
            await subscription.unsubscribe();
          },
        };
      });
      if (kind === 'mint') {
        const createdQuote: MintQuoteBolt11Response = {
          ...env.destinationResponse('new-mint-quote'),
          pubkey: undefined,
          state: 'UNPAID',
          amount_paid: Amount.zero(),
          amount_issued: Amount.zero(),
        };
        spyOn(Wallet.prototype, 'createMintQuote').mockResolvedValue(createdQuote);
        await manager.quotes.mint.create({
          mintUrl: env.fixture.parent.destinationMintUrl,
          method: 'bolt11',
          amount: 8,
          locked: false,
        });
      } else {
        spyOn(Wallet.prototype, 'createMeltQuoteBolt11').mockResolvedValue({
          ...env.sourceResponse('new-melt-quote'),
          state: 'UNPAID',
        });
        await manager.quotes.melt.create({
          mintUrl: env.fixture.parent.sourceMintUrl,
          method: 'bolt11',
          methodData: { invoice },
        });
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      const firstDisposal = manager.dispose();
      await within(entered.promise);
      let disposed = false;
      const disposal = manager.dispose().then(() => {
        disposed = true;
      });
      // Allow queued lifecycle microtasks to finish while unsubscribe is held at the boundary.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const completedBeforeCleanup = disposed;
      release.resolve();
      await within(Promise.all([firstDisposal, disposal]));
      expect(completedBeforeCleanup).toBe(false);
    });
  }

  function holdSubscriptionHandle(manager: Manager) {
    // A socket cannot hold local acquisition open. Gate only the return of its real handle.
    const entered = deferred();
    const release = deferred();
    const subscribe = manager.subscriptions.subscribe.bind(manager.subscriptions);
    spyOn(manager.subscriptions, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args);
      entered.resolve();
      await release.promise;
      return handle;
    });
    return { entered, release };
  }

  async function startSwapWithSockets(
    store?: Repositories,
    initial: 'prepared' | 'source_pending' = 'source_pending',
  ) {
    const env = await setup({ repo: store });

    const { repo, fixture } = env;
    if (initial === 'source_pending') {
      env.setSourceState('PENDING');
      await env.manager.ops.mintSwap.execute('swap');
      await env.manager.ops.mintSwap.refresh('swap');
    } else {
      env.setSourceState('UNPAID');
      env.setDestinationState('UNPAID');
    }
    const before = await env.manager.ops.mintSwap.get('swap');
    expect(before?.state).toBe(initial);
    await env.manager.dispose();
    env.restoreTransport();
    const { sourceMintUrl, destinationMintUrl } = fixture.parent;
    const sockets = new Map<string, ControlledSocket[]>();
    const notifications: { mintUrl: string; connections: number }[] = [];
    const manager = await initializeCoco({
      webSocketFactory: (url) => {
        const mintUrl = 'https://' + new URL(url).host;
        const socket = new ControlledSocket();
        sockets.set(mintUrl, [...(sockets.get(mintUrl) ?? []), socket]);
        return socket;
      },
      plugins: [
        {
          name: 'observe-revocation',
          onInit: (ctx) =>
            ctx.on('mint:untrusted', ({ mintUrl }) => {
              // A plugin registered before the watchers already sees local recovery setup.
              notifications.push({ mintUrl, connections: sockets.get(mintUrl)?.length ?? 0 });
            }),
        },
      ],
      repo,
      seedGetter: async () => new Uint8Array(64).fill(2),
      ...mintSwapRuntimeConfig,
      watchers: {
        ...mintSwapRuntimeConfig.watchers,
        mintOperationWatcher: {},
        meltQuoteWatcher: {},
      },
      processors: {
        ...mintSwapRuntimeConfig.processors,
        mintSwapOperationProcessor: { processIntervalMs: 60_000 },
      },
    });
    managers.push(manager);
    expect(await manager.ops.mintSwap.get('swap')).toEqual(before);
    return { env, manager, sockets, notifications, sourceMintUrl, destinationMintUrl };
  }

  it.each(['memory', 'sqlite'] as const)(
    'restores both newly authorized quotes between parent scans (%s)',
    async (backend) => {
      const database = backend === 'sqlite' ? new Database(':memory:') : undefined;
      const store =
        database && new SqlStorageRepositories({ database: new SqliteDb({ database }) });
      const { env, manager, sockets, sourceMintUrl, destinationMintUrl } =
        await startSwapWithSockets(store, 'prepared');
      try {
        env.setSourceState('PENDING');
        await manager.ops.mintSwap.execute('swap');
        const pending = await manager.ops.mintSwap.refresh('swap');
        expect(pending.state).toBe('source_pending');
        env.sourceCheck.mockClear();
        env.destinationCheck.mockClear();
        for (const [mint, kind, quote] of [
          [destinationMintUrl, 'bolt11_mint_quote', 'destination-quote'],
          [sourceMintUrl, 'bolt11_melt_quote', 'source-quote'],
        ] as const) {
          const original = sockets.get(mint)![0]!;
          await manager.mint.untrustMint(mint);
          expect(original.closed).toBe(true);
          expect(sockets.get(mint)).toHaveLength(2);
          const replacement = sockets.get(mint)![1]!;
          replacement.emit('open');
          expect(replacement.requests.map((request) => request.params)).toEqual([
            expect.objectContaining({ kind, filters: [quote] }),
          ]);
        }
        expect(await manager.ops.mintSwap.get('swap')).toEqual(pending);
        expect(env.melt).toHaveBeenCalledTimes(1);
        expect(env.issuance).not.toHaveBeenCalled();
        // Hybrid transport makes one initial poll for each replacement.
        expect(env.sourceCheck.mock.calls.map(([, quote]) => quote)).toEqual(['source-quote']);
        expect(env.destinationCheck.mock.calls.map(([, , quote]) => quote)).toEqual([
          'destination-quote',
        ]);
      } finally {
        await manager.dispose();
        database?.close();
      }
    },
  );

  async function stopPendingSwap(manager: Manager, repo: Repositories, destinationMintUrl: string) {
    const destination = await manager.quotes.mint.get({
      mintUrl: destinationMintUrl,
      quoteId: 'destination-quote',
    });
    if (destination?.method !== 'bolt11') throw new Error('Missing destination quote');
    // Contradictory accounting stops the parent without completing either quote.
    await repo.mintQuoteRepository.upsertMintQuote({ ...destination, amount: Amount.from(9) });
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('needs_attention');
  }

  it('does not reinstall a stopped parent after an overlapping revocation retires a late handle', async () => {
    const { env, manager, destinationMintUrl, sockets } = await startSwapWithSockets();
    const { entered, release } = holdSubscriptionHandle(manager);
    const first = manager.mint.untrustMint(destinationMintUrl);
    try {
      await within(entered.promise);
      const second = manager.mint.untrustMint(destinationMintUrl);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sockets.get(destinationMintUrl)![1]!.closed).toBe(true);
      await stopPendingSwap(manager, env.repo, destinationMintUrl);
      release.resolve();
      await within(Promise.all([first, second]));
      expect(sockets.get(destinationMintUrl)).toHaveLength(2);
    } finally {
      release.resolve();
    }
  });

  it('withdraws recovery when the parent stops between scans', async () => {
    const { env, manager, sockets, sourceMintUrl, destinationMintUrl } =
      await startSwapWithSockets();
    await stopPendingSwap(manager, env.repo, destinationMintUrl);
    for (const mint of [sourceMintUrl, destinationMintUrl]) {
      await manager.mint.untrustMint(mint);
      expect(sockets.get(mint)).toHaveLength(1);
      expect(sockets.get(mint)![0]!.closed).toBe(true);
    }
    expect(env.melt).toHaveBeenCalledTimes(1);
    expect(env.issuance).not.toHaveBeenCalled();
  });

  it('publishes revocation before a later trust decision while local setup is delayed', async () => {
    const { manager, destinationMintUrl } = await startSwapWithSockets();
    const events: string[] = [];
    const { entered, release } = holdSubscriptionHandle(manager);
    const listener = deferred();
    manager.once('mint:untrusted', async () => {
      events.push('untrusted');
      await listener.promise;
    });
    manager.once('mint:trusted', () => {
      events.push('trusted');
    });
    const revoke = manager.mint.untrustMint(destinationMintUrl);
    try {
      await within(entered.promise);
      const trust = manager.mint.trustMint(destinationMintUrl + '/');
      // Let the later command run while the replacement's real handle is held.
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      await within(Promise.all([revoke, trust]));
      expect(events).toEqual(['untrusted', 'trusted']);
      expect(await manager.mint.isTrustedMint(destinationMintUrl)).toBe(true);
    } finally {
      release.resolve();
      listener.resolve();
    }
  });

  it('rebuilds exact parent observations after Manager closes an untrusted mint', async () => {
    const { env, manager, sockets, notifications, sourceMintUrl, destinationMintUrl } =
      await startSwapWithSockets();
    env.setDestinationState('UNPAID');
    await manager.quotes.mint.import({
      mintUrl: destinationMintUrl,
      method: 'bolt11',
      quote: env.destinationResponse('unrelated'),
    });
    const [source] = sockets.get(sourceMintUrl)!;
    const [destination] = sockets.get(destinationMintUrl)!;
    await manager.mint.untrustMint(sourceMintUrl);
    expect(source!.closed).toBe(true);
    expect(destination!.closed).toBe(false);
    expect(sockets.get(sourceMintUrl)).toHaveLength(2);
    const sourceRecovery = sockets.get(sourceMintUrl)![1]!;
    // No socket opens or acknowledges anything until after the command returns.
    sourceRecovery.emit('open');
    expect(sourceRecovery.requests.map((r) => r.params)).toEqual([
      expect.objectContaining({ kind: 'bolt11_melt_quote', filters: ['source-quote'] }),
    ]);
    const issued = deferred();
    manager.on('mint-quote:updated', ({ quote }) => {
      if (quote.quoteId === 'destination-quote' && quote.amountIssued.equals(8)) issued.resolve();
    });
    env.destinationCheck.mockClear();
    env.setDestinationState('ISSUED');
    // Let the recovery socket open before the completed HTTP quote retires its watch.
    const response = Promise.withResolvers<MintQuoteBolt11Response>();
    env.destinationCheck.mockReturnValueOnce(response.promise);
    try {
      await manager.mint.untrustMint(destinationMintUrl);
      expect(destination!.closed).toBe(true);
      expect(sourceRecovery.closed).toBe(false);
      expect(sockets.get(destinationMintUrl)).toHaveLength(2);
      sockets.get(destinationMintUrl)![1]!.emit('open');
    } finally {
      response.resolve(env.destinationResponse());
    }
    const destinationRecovery = sockets.get(destinationMintUrl)![1]!;
    expect(destinationRecovery.requests.map((r) => r.params)).toEqual([
      expect.objectContaining({ kind: 'bolt11_mint_quote', filters: ['destination-quote'] }),
    ]);
    expect(notifications).toEqual([
      { mintUrl: sourceMintUrl, connections: 2 },
      { mintUrl: destinationMintUrl, connections: 2 },
    ]);
    expect(await manager.mint.isTrustedMint(sourceMintUrl)).toBe(false);
    expect(await manager.mint.isTrustedMint(destinationMintUrl)).toBe(false);
    await expect(
      manager.quotes.mint.import({
        mintUrl: destinationMintUrl,
        method: 'bolt11',
        quote: env.destinationResponse('unrelated'),
      }),
    ).rejects.toThrow('not trusted');
    await within(issued.promise);
    expect(env.destinationCheck.mock.calls).toEqual([
      [destinationMintUrl, 'bolt11', 'destination-quote'],
    ]);
    expect(
      await manager.quotes.mint.get({ mintUrl: destinationMintUrl, quoteId: 'unrelated' }),
    ).toMatchObject({ state: 'UNPAID' });
    expect(await manager.mint.isTrustedMint(destinationMintUrl)).toBe(false);
    await manager.dispose();
    expect(destinationRecovery.closed).toBe(true);
  });

  it('advances from watcher-committed destination accounting without another parent quote check', async () => {
    const env = await setup();
    let { manager, runtime } = env;
    const { sourceCheck, destinationCheck, repo } = env;
    await manager.ops.mintSwap.execute('swap');
    expect((await manager.ops.mintSwap.get('swap'))?.state).toBe('destination_pending');
    await runtime.mintSwapOperationService.reconcileInBackground('swap');
    const observed = deferred();
    await manager.dispose();
    manager = await initializeCoco({
      repo,
      seedGetter: async () => new Uint8Array(64).fill(2),
      ...mintSwapRuntimeConfig,
      watchers: { ...mintSwapRuntimeConfig.watchers, mintOperationWatcher: {} },
      processors: {
        ...mintSwapRuntimeConfig.processors,
        mintSwapOperationProcessor: { processIntervalMs: 5 },
      },
      plugins: [
        {
          name: 'observe-issuance',
          onReady: (ctx) => {
            ctx.on('mint-quote:updated', ({ quote }) => {
              if (quote.quoteId === 'destination-quote' && quote.amountIssued.equals(8))
                observed.resolve();
            });
          },
        },
      ],
    });
    managers.push(manager);
    await within(observed.promise);
    sourceCheck.mockClear();
    destinationCheck.mockClear();
    const completed = deferred();
    manager.on('mint-swap:updated', ({ state }) => {
      if (state === 'completed') completed.resolve();
    });
    spyOn(Date, 'now').mockReturnValue(30_000);
    await within(completed.promise);
    expect((await repo.mintSwap.operationRepository.getById('swap'))?.state).toBe('completed');
    expect(sourceCheck).not.toHaveBeenCalled();
    expect(destinationCheck).not.toHaveBeenCalled();
  });

  for (const event of [
    'melt-quote:updated',
    'mint-quote:updated',
    'mint:metadata-refreshed',
    'mint:updated',
  ] as const) {
    it(`allows ${event} listeners to refresh the same swap`, async () => {
      const { manager, repo } = await setup();
      if (event.startsWith('mint:')) {
        spyOn(MintAdapter.prototype, 'fetchMintMetadata').mockImplementation(async (mintUrl) => ({
          mintUrl,
          mintInfo: (await repo.mintRepository.getMintByUrl(mintUrl))!.mintInfo,
          keysets: await repo.keysetRepository.getKeysetsByMintUrl(mintUrl),
          observedAt: 10_000,
        }));
        spyOn(Date, 'now').mockReturnValue(1_000_000);
      }
      const refreshed = deferred<MintSwapOperation>();
      manager.once(event, async () => {
        refreshed.resolve(manager.ops.mintSwap.refresh('swap'));
        await refreshed.promise;
      });
      await within(manager.ops.mintSwap.execute('swap'));
      expect((await within(refreshed.promise)).state).toBe('completed');
    });
  }

  it('publishes created quotes after the prepared parent is committed and unlocked', async () => {
    const { manager, fixture, sourceResponse, destinationResponse } = await setup({
      prepared: false,
    });
    spyOn(Wallet.prototype, 'createMintQuoteBolt11').mockImplementation(
      async (_amount, ownedPubkey) => ({
        ...destinationResponse(),
        quote: 'created-destination',
        pubkey: ownedPubkey,
        state: 'UNPAID',
        amount_paid: Amount.zero(),
        amount_issued: Amount.zero(),
      }),
    );
    spyOn(Wallet.prototype, 'createMeltQuoteBolt11').mockImplementation(async () => ({
      ...sourceResponse(),
      quote: 'created-source',
      state: 'UNPAID',
    }));
    const events: string[] = [];
    const refreshes: Promise<MintSwapOperation>[] = [];
    for (const event of ['mint-quote:updated', 'melt-quote:updated'] as const) {
      manager.once(event, async () => {
        events.push(event);
        const refresh = manager.ops.mintSwap.refresh('created-swap');
        refreshes.push(refresh);
        await refresh;
      });
    }
    const prepared = await within(
      manager.ops.mintSwap.prepare({ ...fixture.parent, id: 'created-swap' }),
    );
    expect(prepared.state).toBe('prepared');
    expect(events).toEqual(['mint-quote:updated', 'melt-quote:updated']);
    expect((await within(Promise.all(refreshes))).map((op) => op.state)).toEqual([
      'prepared',
      'prepared',
    ]);
  });

  it('settles a shared wallet build before publishing its metadata events', async () => {
    const { manager, runtime, repo, fixture } = await setup();
    spyOn(Date, 'now').mockReturnValue(1_000_000);
    spyOn(MintAdapter.prototype, 'fetchMintMetadata').mockImplementation(async (mintUrl) => ({
      mintUrl,
      mintInfo: (await repo.mintRepository.getMintByUrl(mintUrl))!.mintInfo,
      keysets: await repo.keysetRepository.getKeysetsByMintUrl(mintUrl),
      observedAt: 10_000,
    }));
    const nested = deferred<Wallet>();
    manager.once('mint:metadata-refreshed', async ({ mintUrl }) => {
      nested.resolve(runtime.walletService.getWallet(mintUrl, 'sat'));
      await nested.promise;
    });
    const wallet = await within(
      runtime.walletService.getWallet(fixture.parent.destinationMintUrl, 'sat'),
    );
    expect(await within(nested.promise)).toBe(wallet);
  });

  it('does not log listener errors or quote/proof event payloads', async () => {
    const logs: unknown[] = [];
    const log = (...args: unknown[]) => {
      logs.push(args);
    };
    const logger: Logger = { debug: log, info: log, warn: log, error: log, child: () => logger };
    const { manager } = await setup({ logger });
    const marker = 'private-listener-error-marker';
    manager.on('melt-quote:updated', () => {
      throw new Error(marker);
    });
    manager.on('mint-op:finalized', () => {
      throw new Error(marker);
    });
    await manager.ops.mintSwap.execute('swap');
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('completed');
    expect(JSON.stringify(logs)).not.toContain(marker);
    expect(JSON.stringify(logs)).not.toContain(invoice);
    expect(JSON.stringify(logs)).not.toContain('"secret"');
    expect(JSON.stringify(logs)).toContain('Event handler failed');
  });

  it('persists Retry-After from real locked issuance and recovery', async () => {
    const { manager, issuance } = await setup();
    issuance.mockRejectedValue(new RateLimitError('rate limited', 120_000));
    let parent = await manager.ops.mintSwap.execute('swap');
    expect(parent.state).toBe('destination_pending');
    expect(parent.retry.nextAttemptAt).toBeGreaterThanOrEqual(130_000);
    spyOn(Date, 'now').mockReturnValue(150_000);
    parent = await manager.ops.mintSwap.refresh('swap');
    expect(parent.state).toBe('destination_pending');
    expect(parent.retry.nextAttemptAt).toBeGreaterThanOrEqual(270_000);
    expect(issuance).toHaveBeenCalledTimes(2);
  });

  it('allows quote reentrancy with ordinary watchers and processors enabled', async () => {
    const env = await setup({
      watchers: { mintOperationWatcher: {}, meltQuoteWatcher: {} },
      processors: { mintOperationProcessor: {}, meltSettlementProcessor: {} },
    });
    const { manager } = env;
    env.setSourceState('UNPAID');
    env.setDestinationState('UNPAID');
    const payment = spyOn(MintAdapter.prototype, 'customMeltBolt11').mockImplementation(
      async () => {
        env.setSourceState('PAID');
        env.setDestinationState('PAID');
        return env.sourceResponse();
      },
    );
    const refreshed = deferred<MintSwapOperation>();
    manager.once('melt-quote:updated', async () => {
      refreshed.resolve(manager.ops.mintSwap.refresh('swap'));
      await refreshed.promise;
    });
    await within(manager.ops.mintSwap.execute('swap'));
    expect((await within(refreshed.promise)).state).toBe('completed');
    expect(payment).toHaveBeenCalledTimes(1);
  });

  for (const leg of ['source', 'destination'] as const) {
    it(`uses the active ${leg} watcher observation without a duplicate request`, async () => {
      const env = await setup({
        subscriptions: { fastPollingIntervalMs: 20 },
        watchers: {
          meltQuoteWatcher: { watchExistingPendingQuotesOnStart: leg === 'source' },
          mintOperationWatcher: { watchExistingPendingQuotesOnStart: leg === 'destination' },
        },
      });
      const { manager, runtime, issuance, sourceCheck, destinationCheck } = env;
      if (leg === 'source') env.setSourceState('PENDING');
      else issuance.mockRejectedValue(new Error('response lost'));
      const initial = await manager.ops.mintSwap.execute('swap');
      expect(initial.state).toBe(leg === 'source' ? 'source_pending' : 'destination_pending');
      spyOn(Date, 'now').mockReturnValue(30_000);
      const entered = deferred();
      const response = deferred<ReturnType<typeof env.sourceResponse> | MintQuoteBolt11Response>();
      const check = leg === 'source' ? sourceCheck : destinationCheck;
      check.mockClear();
      check.mockImplementation(async () => {
        entered.resolve();
        return response.promise as never;
      });
      try {
        await manager.ensureSubscriptions();
        await within(entered.promise);
        await within(runtime.mintSwapOperationService.reconcileInBackground('swap'));
        expect(check).toHaveBeenCalledTimes(1);
      } finally {
        response.resolve(leg === 'source' ? env.sourceResponse() : env.destinationResponse());
        await manager.dispose();
      }
    });
  }

  it('does not replace disabled watchers with periodic quote checks', async () => {
    const { manager, runtime, setSourceState, sourceCheck, destinationCheck } = await setup();
    setSourceState('PENDING');
    await manager.ops.mintSwap.execute('swap');
    setSourceState('PAID');
    sourceCheck.mockClear();
    destinationCheck.mockClear();
    for (const now of [30_000, 90_000, 300_000]) {
      spyOn(Date, 'now').mockReturnValue(now);
      await runtime.mintSwapOperationService.reconcileInBackground('swap');
      expect((await manager.ops.mintSwap.get('swap'))?.state).toBe('source_pending');
    }
    expect(sourceCheck).not.toHaveBeenCalled();
    expect(destinationCheck).not.toHaveBeenCalled();
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('destination_pending');
    expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('completed');
    expect(sourceCheck).toHaveBeenCalled();
  });

  for (const parentEnabled of [false, true]) {
    for (const remoteState of ['PAID', 'PENDING', 'UNPAID', 'UNAVAILABLE'] as const) {
      it(`confirms pending source release through ordinary Melt processing once the parent stops (parent=${parentEnabled}, remote=${remoteState})`, async () => {
        const env = await setup({
          processors: {
            mintSwapOperationProcessor: { disabled: !parentEnabled, processIntervalMs: 60_000 },
            meltSettlementProcessor: {},
          },
        });
        const { manager, runtime, repo, fixture, sourceCheck } = env;
        env.setSourceState('UNPAID');
        const earlierResponse = env.sourceResponse();
        env.setSourceState('PENDING');
        await manager.ops.mintSwap.execute('swap');
        expect((await repo.meltOperationRepository.getById('source-child'))?.state).toBe('pending');
        spyOn(Date, 'now').mockReturnValue(11_000);
        await runtime.quoteLifecycle.recordMeltQuoteObservation(
          meltQuoteFromBolt11Response(fixture.parent.sourceMintUrl, earlierResponse),
        );
        const before = await repo.proofRepository.getProofsBySecrets(fixture.parent.sourceMintUrl, [
          'original',
        ]);
        const confirmation = deferred();
        sourceCheck.mockClear();
        sourceCheck.mockImplementation(async () => {
          confirmation.resolve();
          if (remoteState === 'UNAVAILABLE') throw new Error('Confirmation unavailable');
          env.setSourceState(remoteState);
          return env.sourceResponse();
        });
        // The active parent coordinates its source child, so ordinary processing skips it.
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        expect(sourceCheck).not.toHaveBeenCalled();
        expect((await repo.meltOperationRepository.getById('source-child'))?.state).toBe('pending');
        // Stopping the parent releases the child to ordinary resolution, which rechecks it.
        const source = await repo.meltQuoteRepository.getMeltQuote(
          fixture.parent.sourceMintUrl,
          'bolt11',
          'source-quote',
        );
        await repo.meltQuoteRepository.upsertMeltQuote({ ...source!, amount: Amount.from(9) });
        expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('needs_attention');
        await within(confirmation.promise);
        // The public stop drains the admitted check, including canonical commit and settlement.
        await manager.dispose();
        expect(sourceCheck).toHaveBeenCalledTimes(1);
        const child = await repo.meltOperationRepository.getById('source-child');
        const proofs = await repo.proofRepository.getProofsBySecrets(fixture.parent.sourceMintUrl, [
          'original',
        ]);
        if (remoteState === 'PAID') {
          expect(child?.state).toBe('finalized');
          expect(proofs[0]?.state).toBe('spent');
        } else if (remoteState === 'UNPAID') {
          expect(child?.state).toBe('rolled_back');
          expect(proofs[0]?.state).toBe('ready');
          expect(proofs[0]?.usedByOperationId).toBeUndefined();
        } else {
          expect(child?.state).toBe('pending');
          expect(proofs).toEqual(before);
        }
      });
    }
  }

  for (const observationTiming of ['during payment', 'after payment'] as const) {
    for (const remoteState of ['PAID', 'UNPAID', 'UNAVAILABLE'] as const) {
      it(`confirms source non-payment when a watcher response arrives ${observationTiming} and the source is ${remoteState}`, async () => {
        const env = await setup({ watchers: { meltQuoteWatcher: {} } });
        const { manager, runtime, repo, fixture, sourceCheck } = env;
        env.setSourceState('UNPAID');
        const oldResponse = env.sourceResponse();
        const pollEntered = deferred();
        const pollResponse = deferred<ReturnType<typeof env.sourceResponse>>();
        const observationCommitted = deferred();
        const record = runtime.quoteLifecycle.recordMeltQuoteObservation.bind(
          runtime.quoteLifecycle,
        );
        spyOn(runtime.quoteLifecycle, 'recordMeltQuoteObservation').mockImplementation(
          async (...args) => {
            const quote = await record(...args);
            if (quote.lastObservedRemoteStateAt === 11_000) observationCommitted.resolve();
            return quote;
          },
        );
        sourceCheck.mockImplementationOnce(async () => ({ ...oldResponse, expiry: 100_001 }));
        sourceCheck.mockImplementationOnce(async () => {
          pollEntered.resolve();
          return pollResponse.promise;
        });
        const publishObservation = async () => {
          spyOn(Date, 'now').mockReturnValue(11_000);
          pollResponse.resolve(oldResponse);
          await within(observationCommitted.promise);
        };
        spyOn(MintAdapter.prototype, 'customMeltBolt11').mockImplementation(async () => {
          if (observationTiming === 'during payment') await publishObservation();
          env.setSourceState(remoteState === 'UNAVAILABLE' ? 'PAID' : remoteState);
          throw new Error('Source response unavailable');
        });
        try {
          // A changed quote from an explicit refresh starts the watcher. Its separate polling
          // response stays in flight until the test releases it across the payment boundary.
          await manager.quotes.melt.refresh(fixture.parent.sourceQuote);
          await within(pollEntered.promise);
          const executed = await within(manager.ops.mintSwap.execute('swap'));
          expect(executed.state).toBe('source_pending');
          expect(executed.sourceStartedAt).toBe(10_000);
          if (observationTiming === 'after payment') await publishObservation();
          const quote = await runtime.quoteLifecycle.getMeltQuote(
            fixture.parent.sourceMintUrl,
            'bolt11',
            'source-quote',
          );
          expect(quote?.state).toBe('UNPAID');
          expect(quote?.lastObservedRemoteStateAt).toBe(11_000);
          const originalProofs = await repo.proofRepository.getProofsBySecrets(
            fixture.parent.sourceMintUrl,
            ['original'],
          );

          spyOn(Date, 'now').mockReturnValue(30_000);
          sourceCheck.mockClear();
          if (remoteState === 'UNAVAILABLE')
            sourceCheck.mockRejectedValueOnce(new RateLimitError('rate limited', 120_000));
          await within(runtime.mintSwapOperationService.reconcileInBackground('swap'));
          expect(sourceCheck).toHaveBeenCalledTimes(1);
          if (remoteState === 'UNAVAILABLE') {
            const parent = await manager.ops.mintSwap.get('swap');
            expect(parent?.state).toBe('source_pending');
            expect(parent?.retry.nextAttemptAt).toBeGreaterThanOrEqual(150_000);
            expect((await repo.meltOperationRepository.getById('source-child'))?.state).toBe(
              'executing',
            );
            expect(
              await repo.proofRepository.getProofsBySecrets(fixture.parent.sourceMintUrl, [
                'original',
              ]),
            ).toEqual(originalProofs);
            return;
          }
          expect((await manager.ops.mintSwap.get('swap'))?.state).toBe(
            remoteState === 'PAID' ? 'destination_funded' : 'failed',
          );
          expect((await repo.meltOperationRepository.getById('source-child'))?.state).toBe(
            remoteState === 'PAID' ? 'finalized' : 'rolled_back',
          );
          const [proof] = await repo.proofRepository.getProofsBySecrets(
            fixture.parent.sourceMintUrl,
            ['original'],
          );
          expect(proof?.state).toBe(remoteState === 'PAID' ? 'spent' : 'ready');
          if (remoteState === 'PAID') {
            expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('destination_pending');
            expect((await manager.ops.mintSwap.refresh('swap')).state).toBe('completed');
          }
        } finally {
          pollResponse.resolve(oldResponse);
          await manager.dispose();
        }
      });
    }
  }
});
