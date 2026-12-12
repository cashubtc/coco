import {
  Amount,
  deriveKeysetId,
  OutputData,
  type OutputDataCreator,
  type OutputDataLike,
  type SerializedBlindedSignature,
} from '@cashu/cashu-ts';
import { describe, it, beforeEach, afterEach, expect, mock } from 'bun:test';

import { CocoInitializationError, initializeCoco, type CocoConfig, Manager } from '../../Manager';
import { PaymentRequestsApi } from '../../api/PaymentRequestsApi';
import { QuoteApi } from '../../api/QuoteApi';
import type { CoreEvents } from '../../events/types';
import type { Mint } from '../../models/Mint';
import { meltQuoteFromBolt11Response } from '../../models/MeltQuote';
import { mintQuoteFromBolt11Fixture as mintQuoteFromBolt11Response } from '../normalizedMintQuoteFixtures.ts';
import type { PendingMeltOperation } from '../../operations/melt';
import type { PendingMintOperation } from '../../operations/mint';
import { MemoryRepositories } from '../../repositories/memory';
import { NullLogger } from '../../logging';
import type { FinalizedReceiveOperation } from '../../operations/receive/ReceiveOperation';
import type { Plugin, PluginContext } from '../../plugin';
import type { CoreProof, MintInfo } from '../../types';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';

const retiredControls = [
  'enableMintOperationWatcher',
  'disableMintOperationWatcher',
  'enableMeltQuoteWatcher',
  'disableMeltQuoteWatcher',
  'enableProofStateWatcher',
  'disableProofStateWatcher',
  'enableMintOperationProcessor',
  'disableMintOperationProcessor',
  'enableMeltSettlementProcessor',
  'disableMeltSettlementProcessor',
  'enableMintSwapOperationProcessor',
  'disableMintSwapOperationProcessor',
  'requeuePaidMintQuotes',
] as const;
type AssertNever<T extends never> = T;
type NoPublicOwnerControls = AssertNever<Extract<keyof Manager, (typeof retiredControls)[number]>>;
type NoManualActivation = AssertNever<Extract<keyof Manager, 'initPlugins'>>;
type NoMintRequeueEvent = AssertNever<Extract<keyof CoreEvents, 'mint-op:requeue'>>;
type NoMintRequeueOptions = AssertNever<
  Extract<
    keyof NonNullable<NonNullable<CocoConfig['processors']>['mintOperationProcessor']>,
    'maxRetries' | 'baseRetryDelayMs' | 'initialEnqueueDelayMs'
  >
>;

describe('initializeCoco', () => {
  let repositories: MemoryRepositories;
  let seedGetter: () => Promise<Uint8Array>;
  let baseConfig: Pick<CocoConfig, 'repo' | 'seedGetter'>;

  // Dispose every Manager a test creates, so its processor timers cannot fire into later suites
  // that control `setTimeout`.
  const managers: Manager[] = [];
  async function createManager(config: CocoConfig): Promise<Manager> {
    const manager = await initializeCoco(config);
    managers.push(manager);
    return manager;
  }

  afterEach(async () => {
    await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
  });

  beforeEach(() => {
    repositories = new MemoryRepositories();
    seedGetter = async () => new Uint8Array(64);
    baseConfig = {
      repo: repositories,
      seedGetter,
    };
  });

  const mintUrl = 'https://output-creator.test';
  const keypairs = {
    '1': '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  };
  const keysetId = deriveKeysetId(keypairs, { unit: 'sat' });
  const usdKeysetId = deriveKeysetId(keypairs, { unit: 'usd' });
  const secondMintUrl = 'https://second-output-creator.test';

  async function seedOutputCreatorMint(trusted = true): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    for (const url of [mintUrl, secondMintUrl]) {
      await repositories.mintRepository.addNewMint({
        mintUrl: url,
        name: url,
        mintInfo: {
          name: 'Output Creator Test Mint',
          version: '1.0.0',
          pubkey: '',
          contact: [],
          nuts: {
            '4': { methods: [], disabled: false },
            '5': { methods: [], disabled: false },
          },
        } as MintInfo,
        trusted,
        createdAt: now,
        updatedAt: now,
      });
    }
    await repositories.keysetRepository.addKeyset({
      mintUrl,
      id: keysetId,
      unit: 'sat',
      keypairs,
      active: true,
      feePpk: 0,
    });
    await repositories.keysetRepository.addKeyset({
      mintUrl,
      id: usdKeysetId,
      unit: 'usd',
      keypairs,
      active: true,
      feePpk: 0,
    });
    await repositories.keysetRepository.addKeyset({
      mintUrl: secondMintUrl,
      id: keysetId,
      unit: 'sat',
      keypairs,
      active: true,
      feePpk: 0,
    });
  }

  const disabledRuntime = {
    watchers: {
      mintOperationWatcher: { disabled: true },
      proofStateWatcher: { disabled: true },
      meltQuoteWatcher: { disabled: true },
    },
    processors: {
      mintOperationProcessor: { disabled: true },
      meltSettlementProcessor: { disabled: true },
    },
  } satisfies Pick<CocoConfig, 'watchers' | 'processors'>;

  function makeOutput(marker: string, id = keysetId): OutputDataLike {
    return {
      blindedMessage: { amount: Amount.from(1), id, B_: marker },
      blindingFactor: 19n,
      secret: new Uint8Array([1, 2, 3]),
      toProof: mock(() => {
        throw new Error('not used while preparing outputs');
      }),
    };
  }

  async function saveReadyProof(secret: string, amount: number): Promise<void> {
    await repositories.proofRepository.saveProofs(mintUrl, [
      {
        id: keysetId,
        amount: Amount.from(amount),
        secret,
        C: '02' + '11'.repeat(32),
        mintUrl,
        unit: 'sat',
        state: 'ready',
      } as CoreProof,
    ]);
  }

  describe('default behavior', () => {
    it('propagates a custom output data creator through initialized services', async () => {
      await seedOutputCreatorMint();
      const outputCreatorSeed = new Uint8Array(64);
      const creatorReceivers: OutputDataCreator[] = [];
      const createDeterministicData = mock(function (
        this: OutputDataCreator,
        ...args: Parameters<OutputDataCreator['createDeterministicData']>
      ) {
        creatorReceivers.push(this);
        return [makeOutput('custom-deterministic', args[3].id)];
      });
      const outputDataCreator = makeOutputDataCreator({ createDeterministicData });
      await saveReadyProof('output-creator-input', 2);

      const manager = await createManager({
        ...baseConfig,
        ...disabledRuntime,
        seedGetter: async () => outputCreatorSeed,
        outputDataCreator,
      });
      const originalCreateDeterministicData = OutputData.createDeterministicData;
      const originalFetch = globalThis.fetch;
      const restores: { origin: string; keysetId: string }[] = [];
      globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
        const [input, init] = args;
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname !== '/v1/restore') throw new Error(`Unexpected request ${url}`);
        const { outputs } = JSON.parse(String(init?.body));
        expect(outputs[0].B_).toBe('custom-deterministic');
        restores.push({ origin: url.origin, keysetId: outputs[0].id });
        return Response.json({ outputs: [], signatures: [] });
      }, originalFetch);
      OutputData.createDeterministicData = () => {
        throw new Error('built-in deterministic creation must not be used');
      };
      try {
        const prepared = await manager.ops.send.prepare({ mintUrl, amount: 1 });
        expect(prepared.needsSwap).toBe(true);
        expect(createDeterministicData).toHaveBeenCalledTimes(2);
        const deterministicCall = createDeterministicData.mock.calls[0];
        expect(deterministicCall?.[0]).toEqual(Amount.from(1));
        expect(deterministicCall?.[1]).toEqual(new Uint8Array(64));
        expect(deterministicCall?.[2]).toBe(0);
        expect(deterministicCall?.[3]?.id).toBe(keysetId);
        await manager.wallet.restore(mintUrl);
        await manager.wallet.restore(secondMintUrl);
        expect(restores).toContainEqual({ origin: mintUrl, keysetId });
        expect(restores).toContainEqual({ origin: mintUrl, keysetId: usdKeysetId });
        expect(restores).toContainEqual({ origin: secondMintUrl, keysetId });
        for (const receiver of creatorReceivers) {
          expect(receiver).toBe(outputDataCreator);
        }
      } finally {
        OutputData.createDeterministicData = originalCreateDeterministicData;
        globalThis.fetch = originalFetch;
        await manager.dispose();
      }
    });

    it('uses cashu-ts output construction when no creator is configured', async () => {
      await seedOutputCreatorMint();
      const outputCreatorSeed = new Uint8Array(64);
      const builtInOutput = makeOutput('built-in-deterministic');
      const createDeterministicData = mock(() => [builtInOutput]);
      const originalCreateDeterministicData = OutputData.createDeterministicData;
      OutputData.createDeterministicData = createDeterministicData;
      await saveReadyProof('default-output-creator-input', 2);
      let manager: Manager | undefined;

      try {
        manager = await createManager({
          ...baseConfig,
          ...disabledRuntime,
          seedGetter: async () => outputCreatorSeed,
        });
        const prepared = await manager.ops.send.prepare({ mintUrl, amount: 1 });

        expect(prepared.needsSwap).toBe(true);
        expect(createDeterministicData).toHaveBeenCalledTimes(2);
      } finally {
        OutputData.createDeterministicData = originalCreateDeterministicData;
        await manager?.dispose();
      }
    });

    it('should enable all watchers and processors by default', async () => {
      const manager = await createManager(baseConfig);

      // Check that manager is created
      expect(manager).toBeInstanceOf(Manager);

      // Verify watchers are running (they have isRunning methods)
      expect(manager['mintOperationWatcher']?.isRunning()).toBe(true);
      expect(manager['proofStateWatcher']?.isRunning()).toBe(true);
      expect(manager['meltQuoteWatcher']?.isRunning()).toBe(true);

      // Verify processors are running
      expect(manager['mintOperationProcessor']?.isRunning()).toBe(true);
      expect(manager['meltSettlementProcessor']?.isRunning()).toBe(true);
    });

    it('should initialize repositories', async () => {
      const initSpy = mock(() => Promise.resolve());
      const mockRepo = Object.assign(Object.create(repositories), {
        init: initSpy,
      });

      await createManager({
        ...baseConfig,
        repo: mockRepo,
      });

      expect(initSpy).toHaveBeenCalled();
    });

    it('should dispose a partially initialized Manager when startup fails', async () => {
      const originalReconcile = repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes;
      const startupError = new Error('legacy quote reconciliation failed');
      const onDispose = mock(async () => {});
      repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes = mock(async () => {
        throw startupError;
      });

      try {
        await createManager({
          ...baseConfig,
          ...disabledRuntime,
          plugins: [
            {
              name: 'cleanup-observer',
              onDispose,
            },
          ],
        });
        throw new Error('expected initialization to fail');
      } catch (error) {
        expect(error).toBeInstanceOf(CocoInitializationError);
        expect((error as CocoInitializationError).cleanupState).toBe('confirmed');
        expect((error as CocoInitializationError).cause).toBe(startupError);
      } finally {
        repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes = originalReconcile;
      }

      expect(onDispose).toHaveBeenCalledTimes(1);
    });

    it('should report when partial initialization cleanup fails', async () => {
      const originalDispose = Manager.prototype.dispose;
      const cleanupError = new Error('cleanup failed');
      const originalReconcile = repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes;
      const dispose = mock(async () => {
        throw cleanupError;
      });
      repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes = mock(async () => {
        throw new Error('legacy quote reconciliation failed');
      });
      Manager.prototype.dispose = dispose;

      try {
        await createManager({
          ...baseConfig,
          ...disabledRuntime,
        });
        throw new Error('expected initialization to fail');
      } catch (error) {
        expect(error).toBeInstanceOf(CocoInitializationError);
        expect((error as CocoInitializationError).cleanupState).toBe('unconfirmed');
        expect((error as CocoInitializationError).cause).toBeInstanceOf(AggregateError);
      } finally {
        repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes = originalReconcile;
        Manager.prototype.dispose = originalDispose;
      }

      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it('should report plugin cleanup failures as unconfirmed initialization cleanup', async () => {
      const originalReconcile = repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes;
      const originalConsoleError = console.error;
      const startupError = new Error('legacy quote reconciliation failed');
      const cleanupError = new Error('plugin cleanup failed');
      console.error = mock(() => {});
      repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes = mock(async () => {
        throw startupError;
      });

      try {
        await createManager({
          ...baseConfig,
          ...disabledRuntime,
          plugins: [
            {
              name: 'failing-cleanup',
              onDispose: () => {
                throw cleanupError;
              },
            },
          ],
        });
        throw new Error('expected initialization to fail');
      } catch (error) {
        expect(error).toBeInstanceOf(CocoInitializationError);
        expect((error as CocoInitializationError).cleanupState).toBe('unconfirmed');
        expect((error as CocoInitializationError).cause).toBeInstanceOf(AggregateError);
      } finally {
        repositories.legacyMintQuoteRepository.getPendingLegacyMintQuotes = originalReconcile;
        console.error = originalConsoleError;
      }
    });

    it('should expose the dedicated payment requests api', async () => {
      const manager = await createManager(baseConfig);

      expect(manager.paymentRequests).toBeInstanceOf(PaymentRequestsApi);
    });

    it('should expose the dedicated quotes api', async () => {
      const manager = await createManager(baseConfig);

      expect(manager.quotes).toBeInstanceOf(QuoteApi);
    });

    it('should allocate keys atomically through the public keyring api', async () => {
      const manager = await createManager({
        ...baseConfig,
        ...disabledRuntime,
        seedGetter: async () => new Uint8Array(64),
      });

      const [first, second] = await Promise.all([
        manager.keyring.generateKeyPair(true),
        manager.keyring.generateKeyPair(true),
      ]);

      expect(new Set([first.derivationIndex, second.derivationIndex])).toEqual(new Set([0, 1]));
      expect(await repositories.keyRingRepository.getAllPersistedKeyPairs('p2pk')).toHaveLength(2);

      await manager.dispose();
    });

    it('exposes consumer APIs on PluginContext and omits excluded session surfaces', async () => {
      let received!: PluginContext;
      const plugin: Plugin = {
        name: 'consumer-api-plugin',
        onReady: (ctx) => {
          received = ctx;
        },
      };
      await seedOutputCreatorMint();
      await saveReadyProof('plugin-balance-secret', 5);
      const manager = await createManager({ ...baseConfig, ...disabledRuntime, plugins: [plugin] });

      expect(Object.keys(received).sort()).toEqual([
        'history',
        'mint',
        'off',
        'on',
        'once',
        'ops',
        'paymentRequests',
        'quotes',
        'registerExtension',
        'registerIncomingPaymentTransport',
        'wallet',
      ]);
      for (const excluded of [
        'services',
        'keyring',
        'auth',
        'dispose',
        'use',
        'ext',
        'subscriptions',
        'ensureSubscriptions',
        'emit',
      ]) {
        expect(excluded in received).toBe(false);
      }

      const scope = { units: ['sat'] };
      expect(await received.wallet.balances.total(scope)).toEqual(
        await manager.wallet.balances.total(scope),
      );
      const prepared = await received.ops.send.prepare({ mintUrl, amount: 5 });
      const { operation } = await received.ops.send.execute(prepared);
      expect((await manager.ops.send.get(operation.id))?.state).toBe('pending');
    });

    it('delivers full application send events with once, off, and unsubscribe semantics', async () => {
      const deliveries: CoreEvents['send:pending'][] = [];
      const oneShot: CoreEvents['send:pending'][] = [];
      const offDeliveries: CoreEvents['send:pending'][] = [];
      let unsubscribe!: () => void;
      let ctxRef!: PluginContext;
      const offHandler = (event: CoreEvents['send:pending']) => {
        offDeliveries.push(event);
      };
      await seedOutputCreatorMint();
      for (const secret of ['one', 'two', 'three']) await saveReadyProof(secret, 1);
      const manager = await createManager({
        ...baseConfig,
        ...disabledRuntime,
        plugins: [
          {
            name: 'observe-sends',
            onInit(ctx) {
              ctxRef = ctx;
              unsubscribe = ctx.on('send:pending', (event) => {
                deliveries.push(event);
              });
              ctx.on('send:pending', offHandler);
              return ctx.once('send:pending', (event) => {
                oneShot.push(event);
              });
            },
          },
        ],
      });
      async function send() {
        const prepared = await manager.ops.send.prepare({ mintUrl, amount: 1 });
        const { operation, token } = await manager.ops.send.execute(prepared);
        return { mintUrl, operationId: operation.id, operation, token };
      }
      const first = await send();
      ctxRef.off('send:pending', offHandler);
      const second = await send();
      unsubscribe();
      await send();
      expect(deliveries).toEqual([first, second]);
      expect(offDeliveries).toEqual([first]);
      expect(oneShot).toEqual([first]);
    });

    it('reports public listener failures by event name and continues delivery', async () => {
      await seedOutputCreatorMint(false);
      const logger = new NullLogger();
      const reports: unknown[][] = [];
      const reported = Promise.withResolvers<void>();
      logger.error = (...args) => {
        reports.push(args);
        if (reports.length === 2) reported.resolve();
      };
      const manager = await createManager({ ...baseConfig, ...disabledRuntime, logger });
      const release = Promise.withResolvers<void>();
      manager.on('mint:trusted', () => {
        throw new Error('private synchronous error');
      });
      manager.once('mint:trusted', async () => {
        await release.promise;
        throw new Error('private asynchronous error');
      });
      const delivered = mock(() => {});
      manager.on('mint:trusted', delivered);

      await manager.mint.trustMint(mintUrl);
      expect(delivered).toHaveBeenCalledTimes(1);
      release.resolve();
      await reported.promise;
      expect(reports).toEqual([
        ['Event handler failed', { event: 'mint:trusted' }],
        ['Event handler failed', { event: 'mint:trusted' }],
      ]);
    });

    it('uses the original listener snapshot when subscriptions change during delivery', async () => {
      await seedOutputCreatorMint(false);
      const manager = await createManager({ ...baseConfig, ...disabledRuntime });
      const original = mock(() => {});
      const later = mock(() => {});
      manager.once('mint:trusted', () => {
        manager.off('mint:trusted', original);
        manager.on('mint:trusted', later);
      });
      manager.on('mint:trusted', original);
      manager.on('mint:trusted', original);

      await manager.mint.trustMint(mintUrl);
      expect(original).toHaveBeenCalledTimes(1);
      expect(later).not.toHaveBeenCalled();
      await manager.mint.trustMint(secondMintUrl);
      expect(original).toHaveBeenCalledTimes(1);
      expect(later).toHaveBeenCalledTimes(1);
    });

    it('delivers once across overlapping mint trust events', async () => {
      await seedOutputCreatorMint(false);
      const delivered = mock(() => {});
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = 0;
      const manager = await createManager({
        ...baseConfig,
        ...disabledRuntime,
        plugins: [
          {
            name: 'trust-events',
            onReady(ctx) {
              ctx.on('mint:trusted', async () => {
                if (++entered === 2) release();
                await gate;
              });
              ctx.once('mint:trusted', delivered);
            },
          },
        ],
      });
      await Promise.all([manager.mint.trustMint(mintUrl), manager.mint.trustMint(secondMintUrl)]);
      expect(delivered).toHaveBeenCalledTimes(1);
    });

    it('should let plugins import canonical mint quotes through the quote api', async () => {
      const mintUrl = 'https://mint.test';
      const quoteId = 'plugin-import-quote';
      const now = Math.floor(Date.now() / 1000);
      await repositories.mintRepository.addNewMint({
        mintUrl,
        name: mintUrl,
        mintInfo: {
          nuts: {
            '4': { methods: [{ method: 'bolt11', unit: 'sat' }] },
          },
        } as MintInfo,
        trusted: true,
        createdAt: now,
        updatedAt: now,
      } satisfies Mint);

      let importedQuoteId: string | undefined;
      const plugin: Plugin = {
        name: 'quotes-import-plugin',
        onReady: async (ctx) => {
          const quote = await ctx.quotes.mint.import({
            mintUrl,
            method: 'bolt11',
            quote: {
              quote: quoteId,
              request: 'lnbc1pluginimportquote',
              amount: Amount.from(21),
              unit: 'sat',
              expiry: 4_102_444_800,
              state: 'PAID',
            },
          });
          importedQuoteId = quote.quoteId;
        },
      };

      const manager = await createManager({
        ...baseConfig,
        plugins: [plugin],
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
        },
      });

      expect(importedQuoteId).toBe(quoteId);
      await expect(manager.quotes.mint.get({ mintUrl, quoteId })).resolves.toMatchObject({
        mintUrl,
        quoteId,
        method: 'bolt11',
        state: 'PAID',
      });

      await manager.dispose();
    });

    it('does not reconcile canonical quote-only rows into mint operations on startup', async () => {
      await repositories.mintQuoteRepository.upsertMintQuote(
        mintQuoteFromBolt11Response('https://mint.test', {
          quote: 'quote-only-restart',
          request: 'lnbc1quoteonlyrestart',
          amount: Amount.from(10),
          unit: 'sat',
          expiry: Math.floor(Date.now() / 1000) + 3600,
          state: 'UNPAID',
        }),
      );

      const manager = await createManager({
        ...baseConfig,
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
        },
      });

      const operations =
        await repositories.mintOperationRepository.getByMintUrl('https://mint.test');
      const pendingQuotes = await manager.quotes.mint.listPending();

      expect(operations).toHaveLength(0);
      expect(pendingQuotes.map((quote) => quote.quoteId)).toEqual(['quote-only-restart']);
    });

    it('projects mint history remote state from canonical quotes', async () => {
      const manager = await createManager({
        ...baseConfig,
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
        },
      });
      const operation = makePendingMintOperation('mint-op-1', 'quote-1');
      await repositories.mintOperationRepository.create(operation);

      const observedRepositoryEntries: Array<CoreEvents['history:updated']['entry'] | null> = [];
      manager['eventBus'].on('history:updated', async ({ entry }) => {
        observedRepositoryEntries.push(
          await repositories.historyRepository.getHistoryEntryById(entry.id),
        );
      });

      const observedAt = 3_000;
      await repositories.mintQuoteRepository.upsertMintQuote(
        mintQuoteFromBolt11Response(operation.mintUrl, {
          quote: operation.quoteId,
          request: operation.request,
          amount: operation.amount,
          unit: operation.unit,
          expiry: operation.expiry,
          state: 'PAID',
        }),
      );

      await manager['eventBus'].emit('mint-op:pending', {
        mintUrl: operation.mintUrl,
        operationId: operation.id,
        operation: {
          ...operation,
          updatedAt: observedAt,
        },
      });

      expect(observedRepositoryEntries).toHaveLength(1);
      expect(observedRepositoryEntries[0]).toMatchObject({
        id: `mint:${operation.id}`,
        type: 'mint',
        operationId: operation.id,
        state: 'pending',
        remoteState: 'PAID',
      });
    });

    it('does not project history for quote-only updates', async () => {
      const manager = await createManager({
        ...baseConfig,
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
        },
      });

      const observedRepositoryEntries: Array<CoreEvents['history:updated']['entry']> = [];
      manager['eventBus'].on('history:updated', ({ entry }) => {
        observedRepositoryEntries.push(entry);
      });

      const observedAt = 3_000;
      await manager['eventBus'].emit('mint-quote:updated', {
        mintUrl: 'https://mint.test',
        method: 'bolt11',
        quoteId: 'quote-only',
        quote: {
          mintUrl: 'https://mint.test',
          method: 'bolt11',
          quoteId: 'quote-only',
          quote: 'quote-only',
          request: 'lnbc1quoteonly',
          amount: Amount.from(10),
          unit: 'sat',
          expiry: Math.floor(Date.now() / 1000) + 3600,
          state: 'PAID',
          reusable: false,
          amountPaid: Amount.from(10),
          amountIssued: Amount.zero(),
          remoteUpdatedAt: null,
          quoteData: {
            amount: Amount.from(10),
          },
          createdAt: observedAt,
          updatedAt: observedAt,
        },
      });

      expect(observedRepositoryEntries).toHaveLength(0);
    });

    it('should use NullLogger by default', async () => {
      const manager = await createManager(baseConfig);

      expect(manager['logger']).toBeInstanceOf(NullLogger);
      expect(manager.ops.send).toBeDefined();
      expect(manager.ops.receive).toBeDefined();
      expect(manager.ops.mint).toBeDefined();
      expect(manager.ops.melt).toBeDefined();
    });

    it('should accept custom logger', async () => {
      const customLogger = new NullLogger();
      const manager = await createManager({
        ...baseConfig,
        logger: customLogger,
      });

      expect(manager['logger']).toBe(customLogger);
    });

    it('should initialize plugins once before returning', async () => {
      const counters = { init: 0, ready: 0 };
      const extension = { ok: true };

      const manager = await createManager({
        ...baseConfig,
        plugins: [
          {
            name: 'plugin-init',
            onInit: (ctx) => {
              counters.init += 1;
              ctx.registerExtension('pluginInit', extension);
            },
            onReady: () => {
              counters.ready += 1;
            },
          },
        ],
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
        },
      });

      expect(counters).toEqual({ init: 1, ready: 1 });
      expect((manager.ext as Record<string, unknown>).pluginInit).toBe(extension);
    });

    it('should recover payment-request receive attempts during startup', async () => {
      const now = Date.now();
      await repositories.paymentRequestReceiveOperationRepository.create({
        id: 'payment-request-receive-1',
        requestId: 'request-id',
        encodedRequest: 'CREQB-test',
        state: 'active',
        transport: 'inband',
        amount: Amount.from(100),
        unit: 'sat',
        mints: ['https://mint.test'],
        singleUse: true,
        createdAt: now,
        updatedAt: now,
      });
      await repositories.paymentRequestReceiveAttemptRepository.create({
        id: 'attempt-1',
        requestOperationId: 'payment-request-receive-1',
        requestId: 'request-id',
        transport: 'inband',
        payloadHash: 'payload-hash-1',
        mintUrl: 'https://mint.test',
        unit: 'sat',
        grossAmount: Amount.from(100),
        receiveOperationId: 'receive-op-1',
        state: 'receiving',
        createdAt: now,
        updatedAt: now,
      });
      await repositories.receiveOperationRepository.create({
        id: 'receive-op-1',
        state: 'finalized',
        mintUrl: 'https://mint.test',
        unit: 'sat',
        amount: Amount.from(100),
        fee: Amount.from(1),
        inputProofs: [],
        outputData: { keep: [], send: [] },
        source: {
          type: 'payment-request',
          requestOperationId: 'payment-request-receive-1',
          requestId: 'request-id',
          attemptId: 'attempt-1',
          transport: 'inband',
        },
        createdAt: now,
        updatedAt: now,
      } satisfies FinalizedReceiveOperation);

      await createManager({
        ...baseConfig,
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
        },
      });

      const attempt =
        await repositories.paymentRequestReceiveAttemptRepository.getById('attempt-1');
      const operation = await repositories.paymentRequestReceiveOperationRepository.getById(
        'payment-request-receive-1',
      );

      expect(attempt?.state).toBe('finalized');
      expect(attempt?.fee?.equals(Amount.from(1))).toBe(true);
      expect(attempt?.netAmount?.equals(Amount.from(99))).toBe(true);
      expect(operation?.state).toBe('completed');
    });
  });

  function makePendingMintOperation(id: string, quoteId: string): PendingMintOperation {
    return {
      id,
      state: 'pending',
      mintUrl: 'https://mint.test',
      method: 'bolt11',
      methodData: {},
      amount: Amount.from(100),
      unit: 'sat',
      quoteId,
      request: 'lnbc100',
      expiry: null,
      outputData: { keep: [], send: [] },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
  }

  function makePendingMeltOperation(
    id: string,
    quoteId: string,
    overrides: Partial<PendingMeltOperation> = {},
  ): PendingMeltOperation {
    return {
      id,
      state: 'pending',
      mintUrl: 'https://mint.test',
      method: 'bolt11',
      methodData: { invoice: 'lnbc100' },
      amount: Amount.from(100),
      quoteId,
      fee_reserve: Amount.from(1),
      swap_fee: Amount.from(0),
      needsSwap: false,
      inputAmount: Amount.from(101),
      inputProofSecrets: [`input-${id}`],
      changeOutputData: { keep: [], send: [] },
      createdAt: 1_000,
      updatedAt: 2_000,
      ...overrides,
      unit: overrides.unit ?? 'sat',
    };
  }

  function makeInputProof(secret: string, operationId: string): CoreProof {
    return {
      amount: Amount.from(101),
      C: `C_${secret}`,
      id: 'keyset-1',
      secret,
      mintUrl: 'https://mint.test',
      unit: 'sat',
      state: 'inflight',
      usedByOperationId: operationId,
    };
  }

  function makeMeltQuote(
    quoteId: string,
    state: 'UNPAID' | 'PENDING' | 'PAID',
    options: { expired?: boolean; change?: SerializedBlindedSignature[] } = {},
  ) {
    return meltQuoteFromBolt11Response('https://mint.test', {
      quote: quoteId,
      request: 'lnbc100',
      amount: Amount.from(100),
      unit: 'sat',
      fee_reserve: Amount.from(1),
      expiry: Math.floor(Date.now() / 1000) + (options.expired ? -60 : 3600),
      state,
      payment_preimage: state === 'PAID' ? 'preimage-123' : null,
      change: options.change,
    });
  }

  const flushDeferredInitialChecks = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  };

  describe('melt watcher and settlement lifecycle', () => {
    it('starts melt quote watching and settlement processing by default', async () => {
      const manager = await createManager(baseConfig);

      expect(manager['meltQuoteWatcher']?.isRunning()).toBe(true);
      expect(manager['meltSettlementProcessor']?.isRunning()).toBe(true);

      await manager.dispose();
    });

    it('settles a pending melt operation from a canonical melt quote update', async () => {
      const manager = await createManager({
        ...baseConfig,
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
        },
      });
      manager['mintService'].isTrustedMint = mock(async () => true);

      const operation = makePendingMeltOperation('melt-op-settle', 'melt-quote-settle');
      await repositories.proofRepository.saveProofs('https://mint.test', [
        makeInputProof(operation.inputProofSecrets[0]!, operation.id),
      ]);
      await repositories.meltOperationRepository.create(operation);
      await repositories.meltQuoteRepository.upsertMeltQuote(
        makeMeltQuote(operation.quoteId, 'PENDING'),
      );

      await manager['eventBus'].emit('melt-op:pending', {
        mintUrl: operation.mintUrl,
        operationId: operation.id,
        operation,
      });

      const paidQuote = makeMeltQuote(operation.quoteId, 'PAID', { change: [] });
      await repositories.meltQuoteRepository.upsertMeltQuote(paidQuote);
      await manager['eventBus'].emit('melt-quote:updated', {
        mintUrl: paidQuote.mintUrl,
        method: paidQuote.method,
        quoteId: paidQuote.quoteId,
        quote: paidQuote,
      });
      await flushDeferredInitialChecks();

      await expect(
        repositories.meltOperationRepository.getById(operation.id),
      ).resolves.toMatchObject({
        state: 'finalized',
        finalizedData: { preimage: 'preimage-123' },
      });
      await expect(
        repositories.proofRepository.getProofBySecret(
          operation.mintUrl,
          operation.inputProofSecrets[0]!,
        ),
      ).resolves.toMatchObject({ state: 'spent' });

      await manager.dispose();
    });
  });

  const components = [
    'mintOperationWatcher',
    'proofStateWatcher',
    'meltQuoteWatcher',
    'mintOperationProcessor',
    'meltSettlementProcessor',
  ] as const;
  type Component = (typeof components)[number];

  function disabling(name: Component): Pick<CocoConfig, 'watchers' | 'processors'> {
    return name.endsWith('Watcher')
      ? { watchers: { [name]: { disabled: true } } }
      : { processors: { [name]: { disabled: true } } };
  }

  function expectRunningExcept(manager: Manager, disabled: Component): void {
    for (const name of components) {
      if (name === disabled) {
        expect(manager[name]).toBeUndefined();
      } else {
        expect(manager[name]?.isRunning()).toBe(true);
      }
    }
  }

  describe('watchers and processors configuration', () => {
    it('retires runtime owner controls and direct construction', async () => {
      // @ts-expect-error Managers are created through Manager.create() or initializeCoco().
      const construct = () => new Manager(baseConfig);
      void construct;

      const manager = await Manager.create(baseConfig);
      managers.push(manager);
      for (const control of retiredControls) expect(control in manager).toBe(false);
    });
    it.each([...components])('does not start %s when it is disabled', async (name) => {
      const manager = await createManager({ ...baseConfig, ...disabling(name) });

      expectRunningExcept(manager, name);
    });
  });

  describe('plugins', () => {
    it('supports lifecycle-only plugins with extensions and cleanup', async () => {
      const cleanup = mock(() => {});
      const plugin: Plugin = {
        name: 'lifecycle-only',
        onInit(ctx) {
          ctx.registerExtension('lifecycleOnly', { ok: true, legacy: 'services' in ctx });
          return cleanup;
        },
      };
      const manager = await createManager({ ...baseConfig, plugins: [plugin] });
      expect(manager.ext).toMatchObject({ lifecycleOnly: { ok: true, legacy: false } });
      await manager.dispose();
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('should reject duplicate plugin instance registration', async () => {
      const manager = await createManager({
        ...baseConfig,
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
        },
      });
      const plugin = {
        name: 'duplicate-plugin',
      };

      manager.use(plugin);

      expect(() => manager.use(plugin)).toThrow('Plugin "duplicate-plugin" is already registered');
    });

    it('rejects legacy plugins declaring required/optional services before running hooks', async () => {
      const hook = mock(() => {});
      const legacy = {
        name: 'legacy-plugin',
        required: ['mintService'],
        onInit: hook,
        onDispose: hook,
      } as unknown as Plugin;

      await expect(
        initializeCoco({ ...baseConfig, ...disabledRuntime, plugins: [legacy] }),
      ).rejects.toThrow();

      const manager = await createManager({ ...baseConfig, ...disabledRuntime });
      expect(() => manager.use(legacy)).toThrow(/legacy-plugin.*required\/optional/);
      expect(hook).not.toHaveBeenCalled();
    });
  });

  describe('dispose', () => {
    it('should stop owned watchers, processors, and active subscriptions', async () => {
      const manager = await createManager(baseConfig);
      const subscriptionInternals = manager.subscriptions as unknown as {
        subscriptions: Map<string, unknown>;
        activeByMint: Map<string, Set<string>>;
        transportByMint: Map<string, unknown>;
      };

      await manager.subscriptions.subscribe('https://mint.test', 'bolt11_mint_quote', ['quote-1']);

      expect(manager['mintOperationWatcher']?.isRunning()).toBe(true);
      expect(manager['proofStateWatcher']?.isRunning()).toBe(true);
      expect(manager['meltQuoteWatcher']?.isRunning()).toBe(true);
      expect(manager['mintOperationProcessor']?.isRunning()).toBe(true);
      expect(manager['meltSettlementProcessor']?.isRunning()).toBe(true);
      expect(subscriptionInternals.subscriptions.size).toBe(1);
      expect(subscriptionInternals.activeByMint.size).toBe(1);
      expect(subscriptionInternals.transportByMint.size).toBe(1);

      await manager.dispose();

      expect(manager['mintOperationWatcher']?.isRunning()).toBe(false);
      expect(manager['proofStateWatcher']?.isRunning()).toBe(false);
      expect(manager['meltQuoteWatcher']?.isRunning()).toBe(false);
      expect(manager['mintOperationProcessor']?.isRunning()).toBe(false);
      expect(manager['meltSettlementProcessor']?.isRunning()).toBe(false);
      expect(subscriptionInternals.subscriptions.size).toBe(0);
      expect(subscriptionInternals.activeByMint.size).toBe(0);
      expect(subscriptionInternals.transportByMint.size).toBe(0);
    });

    it('should run plugin disposal and cleanup only once', async () => {
      const onDispose = mock(() => {});
      const cleanup = mock(() => {});

      const manager = await createManager({
        ...baseConfig,
        plugins: [
          {
            name: 'dispose-plugin',
            onInit: () => cleanup,
            onDispose,
          },
        ],
      });

      await manager.dispose();
      await manager.dispose();

      expect(onDispose).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('should not recreate subscription transports during plugin cleanup', async () => {
      const manager = await createManager(baseConfig);
      const subscription = await manager.subscriptions.subscribe(
        'https://mint.test',
        'bolt11_mint_quote',
        ['quote-plugin'],
      );
      manager.use({
        name: 'subscription-cleanup-plugin',
        onInit: () => () => subscription.unsubscribe(),
      });
      const subscriptionInternals = manager.subscriptions as unknown as {
        subscriptions: Map<string, unknown>;
        activeByMint: Map<string, Set<string>>;
        transportByMint: Map<string, unknown>;
      };

      expect(subscriptionInternals.subscriptions.size).toBe(1);
      expect(subscriptionInternals.activeByMint.size).toBe(1);
      expect(subscriptionInternals.transportByMint.size).toBe(1);

      await manager.dispose();

      expect(subscriptionInternals.subscriptions.size).toBe(0);
      expect(subscriptionInternals.activeByMint.size).toBe(0);
      expect(subscriptionInternals.transportByMint.size).toBe(0);
    });

    it('should not restart background work after disposal', async () => {
      const manager = await createManager(baseConfig);

      await manager.dispose();
      await manager.ensureSubscriptions();

      expect(manager['mintOperationWatcher']?.isRunning()).toBe(false);
      expect(manager['proofStateWatcher']?.isRunning()).toBe(false);
      expect(manager['meltQuoteWatcher']?.isRunning()).toBe(false);
      expect(manager['mintOperationProcessor']?.isRunning()).toBe(false);
      expect(manager['meltSettlementProcessor']?.isRunning()).toBe(false);
    });
  });

  describe('API availability', () => {
    it('should expose all public APIs regardless of watcher/processor config', async () => {
      const manager = await createManager({
        ...baseConfig,
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
          meltQuoteWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
          meltSettlementProcessor: { disabled: true },
        },
      });

      expect(manager.mint).toBeDefined();
      expect(manager.wallet).toBeDefined();
      expect(manager.history).toBeDefined();
      expect(manager.subscriptions).toBeDefined();
    });

    it('exposes typed event subscription helpers and manager-owned event side effects', async () => {
      const manager = await createManager({
        ...baseConfig,
        watchers: {
          mintOperationWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
          meltQuoteWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
          meltSettlementProcessor: { disabled: true },
        },
      });

      const observedCounters: number[] = [];
      const onCounter = ({ counter }: CoreEvents['counter:updated']) => {
        observedCounters.push(counter);
      };
      manager.on('counter:updated', onCounter);
      await manager['eventBus'].emit('counter:updated', {
        counter: 1,
        keysetId: 'keyset-1',
        mintUrl: 'https://mint.test',
      });
      manager.off('counter:updated', onCounter);
      await manager['eventBus'].emit('counter:updated', {
        counter: 2,
        keysetId: 'keyset-1',
        mintUrl: 'https://mint.test',
      });

      const onceCounters: number[] = [];
      manager.once('counter:updated', ({ counter }) => {
        onceCounters.push(counter);
      });
      await manager['eventBus'].emit('counter:updated', {
        counter: 3,
        keysetId: 'keyset-1',
        mintUrl: 'https://mint.test',
      });
      await manager['eventBus'].emit('counter:updated', {
        counter: 4,
        keysetId: 'keyset-1',
        mintUrl: 'https://mint.test',
      });

      const closeMint = mock(() => undefined);
      manager.subscriptions.closeMint = closeMint;
      const clearCache = mock(() => undefined);
      manager['walletService'].clearCache = clearCache;

      await manager['eventBus'].emit('mint:untrusted', { mintUrl: 'https://mint.test' });
      await manager['eventBus'].emit('auth-session:updated', { mintUrl: 'https://mint.test' });
      await manager['eventBus'].emit('auth-session:deleted', { mintUrl: 'https://mint.test' });

      expect(observedCounters).toEqual([1]);
      expect(onceCounters).toEqual([3]);
      expect(closeMint).toHaveBeenCalledWith('https://mint.test');
      expect(clearCache).toHaveBeenCalledTimes(2);
      expect(clearCache).toHaveBeenCalledWith('https://mint.test');
    });
  });
});
