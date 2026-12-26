import { Amount, deriveKeysetId, JSONInt } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { v3Proofs } from '../../../adapter-tests/src/fixtures/v3.ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { initializeCoco, Manager, type CocoConfig } from '../../Manager.ts';
import { NullLogger } from '../../logging/NullLogger.ts';
import {
  meltQuoteFromBolt11Response,
  meltQuoteFromOnchainResponse,
  type MeltQuote,
} from '../../models/MeltQuote.ts';
import type { PluginContext } from '../../plugin.ts';
import type { WsRequest } from '../../infra/SubscriptionProtocol.ts';
import type {
  PendingMeltOperation,
  PreparedMeltOperation,
} from '../../operations/melt/MeltOperation.ts';
import type { Repositories } from '../../repositories/index.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { computeYHex, computeYHexForProofs } from '../../utils.ts';
import { deferred } from '../fixtures/MintSwapRuntime.ts';
import { pendingSend } from '../fixtures/SendOperation.ts';
import { overrideTransactions } from '../overrideTransactions.ts';
import { mintQuoteFromBolt11Fixture } from '../normalizedMintQuoteFixtures.ts';

const mintUrl = 'https://background.test';
const keys = { '1': '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' };
const keysetId = deriveKeysetId(keys, { unit: 'sat' });
const seed = new Uint8Array(64).fill(1);
const disabledRuntime = {
  watchers: {
    mintOperationWatcher: { disabled: true },
    meltQuoteWatcher: { disabled: true },
    proofStateWatcher: { disabled: true },
  },
  processors: {
    mintOperationProcessor: { disabled: true },
    meltSettlementProcessor: { disabled: true },
    mintSwapOperationProcessor: { disabled: true },
  },
};

// These workflows need responses a real mint cannot produce on demand: conflicting or incomplete
// evidence, pending Melts, and proof that no redundant request was made. The shared integration suite
// covers the rest against a real mint. They use the Session facade and real storage, transactions,
// handlers and events. Live-work tests execute a prepared Melt after owner startup.
describe.each(['memory', 'sqlite'] as const)('background progression (%s)', (adapter) => {
  let repo: Repositories;
  let database: Database | undefined;
  let coco: Manager;
  let events: Pick<PluginContext, 'on' | 'once' | 'off'>;
  let originalFetch: typeof fetch;
  let requests: string[];
  let meltState: 'PENDING' | 'PAID' | 'UNPAID';
  let meltChecks: Array<() => Response | Promise<Response>>;
  let mintState: 'UNPAID' | 'PAID' | 'ISSUED';
  let proofState: 'UNSPENT' | 'SPENT';
  let spentYs: Set<string>;
  let proofChecks: string[][];
  let socketRequests: WsRequest[];
  let receiveSocketMessage: (event: { data: string }) => void;
  let subscribed: Promise<WsRequest>;
  let sessionConfig: CocoConfig;

  async function openSession(selection: Pick<CocoConfig, 'watchers' | 'processors'>) {
    await coco.dispose();
    coco = await initializeCoco({
      ...sessionConfig,
      watchers: { ...disabledRuntime.watchers, ...selection.watchers },
      processors: { ...disabledRuntime.processors, ...selection.processors },
    });
  }

  beforeEach(async () => {
    database = adapter === 'sqlite' ? new Database(':memory:') : undefined;
    repo = database
      ? new SqlStorageRepositories({ database: new SqliteDb({ database }) })
      : new MemoryRepositories();
    await repo.init();
    const now = Math.floor(Date.now() / 1000);
    await repo.mintRepository.addNewMint({
      mintUrl,
      name: 'Background test mint',
      trusted: true,
      createdAt: now,
      updatedAt: now,
      mintInfo: {
        name: 'Background test mint',
        version: 'test',
        pubkey: '',
        contact: [],
        nuts: {
          '4': {
            methods: [
              {
                method: 'bolt11',
                method_name: 'bolt11',
                unit: 'sat',
                min_amount: 1,
                max_amount: 100,
              },
            ],
            disabled: false,
          },
          '5': {
            methods: [
              {
                method: 'bolt11',
                method_name: 'bolt11',
                unit: 'sat',
                min_amount: 1,
                max_amount: 100,
              },
            ],
            disabled: false,
          },
          '11': { supported: true },
        },
      },
    });
    await repo.keysetRepository.addKeyset({
      mintUrl,
      id: keysetId,
      unit: 'sat',
      keypairs: keys,
      active: true,
      feePpk: 0,
    });
    requests = [];
    meltChecks = [];
    socketRequests = [];
    const subscription = deferred<WsRequest>();
    subscribed = subscription.promise;
    meltState = 'PENDING';
    mintState = 'PAID';
    proofState = 'SPENT';
    spentYs = new Set();
    proofChecks = [];
    const respond = (
      path: string,
      body: {
        outputs?: { id: string; amount: number; B_: string }[];
        Ys?: string[];
        quote?: string;
      },
    ): unknown => {
      if (path === '/v1/melt/bolt11') return { ...remoteMelt('PENDING'), quote: body.quote };
      if (path.startsWith('/v1/melt/quote/')) {
        const check = meltChecks.shift();
        if (check) return check();
        if (path.startsWith('/v1/melt/quote/bolt11/')) {
          return { ...remoteMelt(meltState), quote: path.split('/').pop() };
        }
      }
      if (path.startsWith('/v1/mint/quote/bolt11/')) return remoteMint(mintState);
      // The amount-1 mint key has private scalar 1, so a blind signature is B_ itself.
      if (path === '/v1/swap')
        return {
          signatures: body.outputs!.map((output) => ({
            id: output.id,
            amount: output.amount,
            C_: output.B_,
          })),
        };
      if (path === '/v1/mint/bolt11') {
        if (mintState === 'ISSUED')
          return new Response(JSON.stringify({ code: 20002, detail: 'already issued' }), {
            status: 400,
          });
        return {
          signatures: body.outputs!.map((output) => ({
            id: output.id,
            amount: output.amount,
            C_: output.B_,
          })),
        };
      }
      if (path === '/v1/restore')
        return {
          outputs: body.outputs,
          signatures: body.outputs!.map((output) => ({
            id: output.id,
            amount: output.amount,
            C_: output.B_,
          })),
        };
      if (path === '/v1/checkstate') {
        proofChecks.push(body.Ys!);
        return {
          states: body.Ys!.map((Y) => ({ Y, state: spentYs.has(Y) ? 'SPENT' : proofState })),
        };
      }
      throw new Error(`Unexpected mint request: ${path}`);
    };
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.origin !== mintUrl) throw new Error(`Unexpected mint: ${url.origin}`);
      requests.push(url.pathname);
      const response = await respond(url.pathname, init?.body ? JSON.parse(String(init.body)) : {});
      return response instanceof Response ? response : Response.json(response);
    }) as typeof fetch;
    sessionConfig = {
      repo,
      seedGetter: async () => seed,
      ...disabledRuntime,
      plugins: [
        {
          name: 'background-test-events',
          onReady: (ctx) => {
            events = ctx;
          },
        },
      ],
      // Keep the real hybrid/polling transport; tests control only protocol-boundary messages.
      webSocketFactory: () => ({
        send(data) {
          const request = JSON.parse(data) as WsRequest;
          socketRequests.push(request);
          if (request.method === 'subscribe') subscription.resolve(request);
        },
        close() {},
        removeEventListener() {},
        addEventListener(type, listener) {
          if (type === 'open') queueMicrotask(() => listener({}));
          if (type === 'message') receiveSocketMessage = listener;
        },
      }),
    };
    coco = await initializeCoco(sessionConfig);
  });

  afterEach(async () => {
    await coco?.dispose();
    globalThis.fetch = originalFetch;
    database?.close();
  });

  function remoteMelt(state: typeof meltState) {
    return {
      quote: 'melt',
      request: 'invoice',
      amount: 1,
      fee_reserve: 0,
      unit: 'sat',
      expiry: 9_999_999_999,
      state,
      payment_preimage: state === 'PAID' ? 'preimage' : null,
    };
  }

  function remoteMint(state: typeof mintState) {
    return { quote: 'mint', request: 'invoice', amount: 1, unit: 'sat', expiry: null, state };
  }

  async function seedMelt(
    state: typeof meltState,
    incomplete = false,
    operationState: 'pending' | 'prepared' = 'pending',
    quoteId = 'melt',
  ) {
    const quote = meltQuoteFromBolt11Response(mintUrl, {
      ...remoteMelt(state),
      quote: quoteId,
      amount: Amount.from(1),
      fee_reserve: Amount.zero(),
    });
    if (incomplete) quote.change = undefined;
    return persistMelt(quote, { invoice: quote.request }, operationState);
  }

  async function persistMelt(
    quote: MeltQuote,
    methodData: PendingMeltOperation['methodData'],
    operationState: 'pending' | 'prepared',
  ) {
    const { quoteId, method, amount } = quote;
    await repo.meltQuoteRepository.upsertMeltQuote(quote);
    const operation: PendingMeltOperation | PreparedMeltOperation = {
      id: quoteId + '-op',
      state: operationState,
      mintUrl,
      unit: 'sat',
      method,
      methodData,
      quoteId,
      amount,
      fee_reserve: Amount.zero(),
      swap_fee: Amount.zero(),
      needsSwap: false,
      inputAmount: amount,
      inputProofSecrets: [quoteId + '-input'],
      changeOutputData: { keep: [], send: [] },
      createdAt: 1,
      updatedAt: 2,
    };
    await repo.meltOperationRepository.create(operation);
    await repo.proofRepository.saveProofs(mintUrl, [
      {
        id: keysetId,
        amount,
        C: keys['1'],
        secret: operation.inputProofSecrets[0]!,
        mintUrl,
        unit: 'sat',
        state: operationState === 'pending' ? 'inflight' : 'ready',
        usedByOperationId: operation.id,
      },
    ]);
    return operation;
  }

  async function executePendingMelt(quoteId = 'melt') {
    const prepared = await seedMelt('UNPAID', false, 'prepared', quoteId);
    return coco.ops.melt.execute(prepared.id);
  }

  function trackMeltFinalizations() {
    const finalized: string[] = [];
    coco.on('melt-op:finalized', ({ operationId }) => {
      finalized.push(operationId);
    });
    return finalized;
  }

  function expectMeltRequests(quoteChecks: number) {
    expect(requests).toEqual([
      '/v1/melt/bolt11',
      ...Array(quoteChecks).fill('/v1/melt/quote/bolt11/melt'),
    ]);
  }

  function holdMeltCheck() {
    const entered = deferred();
    const response = deferred<Response>();
    meltChecks.push(() => {
      entered.resolve();
      return response.promise;
    });
    return { entered: entered.promise, respond: response.resolve };
  }

  function failedMeltCheck() {
    return Response.json({ code: 10000, detail: 'check failed' }, { status: 400 });
  }

  // Hold the real operation lock through transport I/O. A failed request leaves any
  // concurrently committed evidence for the processor to assess after the lock is released.
  async function blockMeltRefresh(operationId: string) {
    const check = holdMeltCheck();
    const refreshing = coco.ops.melt.refresh(operationId);
    await check.entered;
    return async () => {
      check.respond(failedMeltCheck());
      await expect(refreshing).rejects.toThrow();
    };
  }

  async function holdBackgroundConfirmation() {
    await openSession({ processors: { meltSettlementProcessor: {} } });
    const operation = await executePendingMelt();
    // UNPAID requires a second, fresh check under the operation lock before rollback.
    meltChecks.push(() => Response.json(remoteMelt('UNPAID')));
    const confirmation = holdMeltCheck();
    await coco.quotes.melt.refresh({ mintUrl, quoteId: operation.quoteId });
    await confirmation.entered;
    return { operation, respond: confirmation.respond };
  }

  async function expectPending(work: Promise<unknown>) {
    // Let runnable work finish while the transport is still blocked.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(Bun.peek.status(work)).toBe('pending');
  }

  // Arrange historical storage at the commit boundary, before the coordinator publishes
  // pending interest. A listener cannot hold the operation lock while preparing this state.
  async function openWithPendingEvidence(arrange: () => Promise<void>) {
    let arranged = false;
    sessionConfig.repo = overrideTransactions(repo, async (work) => {
      const result = await repo.withTransaction(work);
      if (
        !arranged &&
        (await repo.meltOperationRepository.getById('melt-op'))?.state === 'pending'
      ) {
        arranged = true;
        await arrange();
      }
      return result;
    });
    await openSession({ processors: { meltSettlementProcessor: {} } });
  }

  async function cacheMelt(state: typeof meltState, incomplete = false) {
    const quote = meltQuoteFromBolt11Response(mintUrl, {
      ...remoteMelt(state),
      amount: Amount.from(1),
      fee_reserve: Amount.zero(),
    });
    if (incomplete) quote.change = undefined;
    await repo.meltQuoteRepository.upsertMeltQuote(quote);
  }

  async function seedMint(state: typeof mintState = 'UNPAID') {
    const quote = mintQuoteFromBolt11Fixture(mintUrl, {
      ...remoteMint(state),
      state,
      amount: Amount.from(1),
    });
    await repo.mintQuoteRepository.upsertMintQuote(quote);
    return coco.ops.mint.prepare({ quote, amount: 1 });
  }

  it.each(['PAID', 'UNPAID'] as const)(
    'advances cached %s Melt evidence with confirmation only for nonpayment',
    async (state) => {
      await openWithPendingEvidence(() => cacheMelt(state));
      meltState = state;
      await executePendingMelt();
      await coco.dispose();
      expect((await coco.ops.melt.get('melt-op'))?.state).toBe(
        state === 'PAID' ? 'finalized' : 'rolled_back',
      );
      expect((await repo.proofRepository.getProofBySecret(mintUrl, 'melt-input'))?.state).toBe(
        state === 'PAID' ? 'spent' : 'ready',
      );
      expect(requests).toEqual(
        state === 'PAID' ? ['/v1/melt/bolt11'] : ['/v1/melt/bolt11', '/v1/melt/quote/bolt11/melt'],
      );
    },
  );

  it.each([false, true])(
    'leaves waiting or incomplete Melt evidence pending (incomplete=%s)',
    async (incomplete) => {
      await openWithPendingEvidence(() => cacheMelt(incomplete ? 'PAID' : 'PENDING', incomplete));
      await executePendingMelt();
      await coco.dispose();
      const quote = await coco.quotes.melt.get({ mintUrl, quoteId: 'melt' });
      expect(quote?.state).toBe(incomplete ? 'PAID' : 'PENDING');
      if (incomplete) expect(quote?.change).toBeUndefined();
      expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
      expect(
        (await repo.proofRepository.getProofBySecret(mintUrl, 'melt-input'))?.usedByOperationId,
      ).toBe('melt-op');
      expect(requests).toEqual(['/v1/melt/bolt11']);
    },
  );

  it('reassesses canonical state instead of advancing from an obsolete event payload', async () => {
    const pending = meltQuoteFromBolt11Response(mintUrl, {
      ...remoteMelt('PENDING'),
      amount: Amount.from(1),
      fee_reserve: Amount.zero(),
    });
    await openSession({ processors: { meltSettlementProcessor: {} } });
    const operation = await executePendingMelt();
    const failRefresh = await blockMeltRefresh(operation.id);
    try {
      meltState = 'PAID';
      const paid = await coco.quotes.melt.refresh({ mintUrl, quoteId: 'melt' });
      expect(paid.state).toBe('PAID');
      await repo.meltQuoteRepository.upsertMeltQuote(pending);
    } finally {
      await failRefresh();
    }
    await coco.dispose();
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
    expectMeltRequests(2);
  });

  it('preserves input ownership when cached settlement conflicts with local proofs', async () => {
    await openWithPendingEvidence(async () => {
      await cacheMelt('PAID');
      await repo.proofRepository.releaseProofs(mintUrl, ['melt-input']);
      await repo.proofRepository.setProofState(mintUrl, ['melt-input'], 'ready');
      await repo.proofRepository.reserveProofs(mintUrl, ['melt-input'], 'other-operation');
      await repo.proofRepository.setProofState(mintUrl, ['melt-input'], 'inflight');
    });
    await executePendingMelt();
    await coco.dispose();
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
    expect(
      (await repo.proofRepository.getProofBySecret(mintUrl, 'melt-input'))?.usedByOperationId,
    ).toBe('other-operation');
    expect(requests).toEqual(['/v1/melt/bolt11']);
  });

  it('requires committed non-payment observation metadata before releasing Melt inputs', async () => {
    await openWithPendingEvidence(async () => {
      await cacheMelt('UNPAID');
      const quote = (await coco.quotes.melt.get({ mintUrl, quoteId: 'melt' }))!;
      if (adapter === 'sqlite') {
        database!.run('UPDATE coco_cashu_melt_quotes SET lastObservedRemoteStateAt = NULL');
      } else {
        await repo.meltQuoteRepository.upsertMeltQuote({
          ...quote,
          lastObservedRemoteStateAt: undefined,
        });
      }
    });
    await executePendingMelt();
    await coco.dispose();
    const stored = await coco.quotes.melt.get({ mintUrl, quoteId: 'melt' });
    expect(stored?.state).toBe('UNPAID');
    expect(stored?.lastObservedRemoteStateAt).toBeUndefined();
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
    expect(requests).toEqual(['/v1/melt/bolt11']);
  });

  it('observes without processing, then consumes cached evidence in a new Session', async () => {
    await seedMelt('PENDING');
    meltState = 'PAID';
    const quote = await coco.quotes.melt.refresh({ mintUrl, quoteId: 'melt' });
    expect(quote.state).toBe('PAID');
    expect(quote.change).toEqual([]); // omitted PAID change is normalized at observation
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
    await openSession({ processors: { meltSettlementProcessor: {} } });
    await coco.dispose();
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('finalized');
    expect(requests).toEqual(['/v1/melt/quote/bolt11/melt']);
  });

  it.each(['mint', 'melt'] as const)(
    'publishes a committed %s quote during setup and drains the late handle on disposal',
    async (family) => {
      await openSession({ watchers: { mintOperationWatcher: {}, meltQuoteWatcher: {} } });
      if (family === 'melt') await seedMelt('UNPAID');
      const entered = deferred();
      const release = deferred();
      const retiring = deferred();
      const cleanup = deferred();
      const observed = deferred();
      const subscribe = coco.subscriptions.subscribe.bind(coco.subscriptions);
      // The wire request needs no acknowledgement. Gate delivery of the real local handle.
      const transport = spyOn(coco.subscriptions, 'subscribe').mockImplementation(
        async (...args) => {
          const handle = await subscribe(...args);
          entered.resolve();
          await release.promise;
          return {
            ...handle,
            unsubscribe: async () => {
              retiring.resolve();
              await cleanup.promise;
              await handle.unsubscribe();
            },
          };
        },
      );
      coco.once(`${family}-quote:updated`, () => observed.resolve());
      try {
        const command =
          family === 'mint'
            ? coco.quotes.mint.import({
                mintUrl,
                method: 'bolt11',
                quote: { ...remoteMint('PAID'), amount: Amount.from(1) },
              })
            : coco.quotes.melt.refresh({ mintUrl, quoteId: 'melt' });
        await Promise.all([command, observed.promise, entered.promise]);
        const disposing = coco.dispose();
        await expectPending(disposing);
        release.resolve();
        await retiring.promise;
        await expectPending(disposing);
        cleanup.resolve();
        await disposing;
        expect(transport).toHaveBeenCalledTimes(1);
        expect(socketRequests.filter(({ method }) => method === 'unsubscribe')).toHaveLength(1);
      } finally {
        release.resolve();
        cleanup.resolve();
        await coco.dispose();
        transport.mockRestore();
      }
    },
  );

  it('publishes Mint completion while checking the remaining quote owner and reports a storage failure', async () => {
    const checking = deferred();
    const release = deferred();
    const failure = new Error('Failed to check trust');
    let issued = false;
    repo.mintRepository = new Proxy(repo.mintRepository, {
      get(target, key) {
        if (key === 'isTrustedMint')
          return async (url: string) => {
            if (!issued) return target.isTrustedMint(url);
            checking.resolve();
            await release.promise;
            throw failure;
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const errors: unknown[] = [];
    const logger = new NullLogger();
    logger.error = (message, context) => {
      errors.push({ message, context });
    };
    sessionConfig.logger = logger;
    await openSession({ watchers: { mintOperationWatcher: {} } });
    const operation = await seedMint('PAID');
    const subscription = await subscribed;
    const finalized = deferred();
    coco.once('proofs:saved', () => {
      issued = true;
    });
    coco.once('mint-op:finalized', () => finalized.resolve());
    try {
      const [result] = await Promise.all([
        coco.ops.mint.execute(operation.id),
        finalized.promise,
        checking.promise,
      ]);
      expect(result.state).toBe('finalized');
      expect(socketRequests.some(({ method }) => method === 'unsubscribe')).toBe(false);
    } finally {
      release.resolve();
      await coco.dispose();
    }
    expect(errors).toEqual([
      {
        message: 'Failed to remove mint operation watch interest',
        context: { operationId: operation.id, err: failure },
      },
    ]);
    expect(
      socketRequests.filter(
        ({ method, params }) =>
          method === 'unsubscribe' && params.subId === subscription.params.subId,
      ),
    ).toHaveLength(1);
  });

  it('returns a pending Melt during its initial settlement check and drains that check on disposal', async () => {
    await openWithPendingEvidence(() => cacheMelt('UNPAID'));
    const confirmation = holdMeltCheck();
    const pending = deferred();
    const completed = trackMeltFinalizations();
    coco.once('melt-op:pending', () => pending.resolve());
    try {
      const [result] = await Promise.all([
        executePendingMelt(),
        pending.promise,
        confirmation.entered,
      ]);
      expect(result.state).toBe('pending');
      const disposing = coco.dispose();
      await expectPending(disposing);
      confirmation.respond(Response.json(remoteMelt('PAID')));
      await disposing;
      expect(completed).toEqual(['melt-op']);
      expect((await coco.ops.melt.get('melt-op'))?.state).toBe('finalized');
      expectMeltRequests(1);
    } finally {
      confirmation.respond(failedMeltCheck());
    }
  });

  it('publishes a finalized Melt while its quote subscription is retiring', async () => {
    await openSession({
      watchers: { meltQuoteWatcher: {} },
      processors: { meltSettlementProcessor: {} },
    });
    const operation = await executePendingMelt();
    await subscribed;
    const retiring = deferred();
    const release = deferred();
    const finalized = deferred();
    coco.once('melt-op:finalized', () => finalized.resolve());
    const unsubscribe = coco.subscriptions.unsubscribe.bind(coco.subscriptions);
    const transport = spyOn(coco.subscriptions, 'unsubscribe').mockImplementation(
      async (...args) => {
        retiring.resolve();
        await release.promise;
        await unsubscribe(...args);
      },
    );
    try {
      meltState = 'PAID';
      const [result] = await Promise.all([
        coco.ops.melt.refresh(operation.id),
        finalized.promise,
        retiring.promise,
      ]);
      expect(result.state).toBe('finalized');
      const disposing = coco.dispose();
      await expectPending(disposing);
      release.resolve();
      await disposing;
      expect(socketRequests.filter(({ method }) => method === 'unsubscribe')).toHaveLength(1);
    } finally {
      release.resolve();
      await coco.dispose();
      transport.mockRestore();
    }
  });

  it('lets a watcher persist polling evidence while processing is disabled', async () => {
    await openSession({ watchers: { meltQuoteWatcher: {} } });
    meltState = 'PAID';
    const observed = new Promise<void>((resolve) =>
      coco.on('melt-quote:updated', ({ quote }) => {
        if (quote.state === 'PAID') resolve();
      }),
    );
    await executePendingMelt();
    await observed;
    await coco.dispose();
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
    expect((await coco.quotes.melt.get({ mintUrl, quoteId: 'melt' }))?.change).toEqual([]);
    expectMeltRequests(1);
  });

  it('repairs watcher delivery while keeping a processor explicitly disabled', async () => {
    await openSession({ watchers: { meltQuoteWatcher: {} } });

    await executePendingMelt();
    const subscription = await subscribed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await coco.ensureSubscriptions();
    const observed = new Promise<void>((resolve) =>
      coco.on('melt-quote:updated', ({ quote }) => {
        if (quote.state === 'PAID') resolve();
      }),
    );
    receiveSocketMessage({
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'subscribe',
        params: { subId: subscription.params.subId, payload: remoteMelt('PAID') },
      }),
    });
    await observed;
    await coco.dispose();
    expect((await coco.quotes.melt.get({ mintUrl, quoteId: 'melt' }))?.state).toBe('PAID');
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
    expectMeltRequests(1);
  });

  it('runs one-time Mint recovery with every background owner omitted', async () => {
    const operation = await seedMint();
    await coco.dispose();
    coco = await initializeCoco({ ...sessionConfig, ...disabledRuntime });
    expect((await coco.ops.mint.get(operation.id))?.state).toBe('finalized');
    expect(requests).toContain('/v1/mint/quote/bolt11/mint');
    expect(requests).toContain('/v1/mint/bolt11');
  });

  it('keeps owners omitted at initialization absent during networking repair', async () => {
    const watchers = structuredClone(disabledRuntime.watchers);
    const processors = structuredClone(disabledRuntime.processors);
    await coco.dispose();
    coco = await initializeCoco({ ...sessionConfig, watchers, processors });
    for (const owner of Object.values(watchers)) owner.disabled = false;
    for (const owner of Object.values(processors)) owner.disabled = false;

    await seedMelt('PENDING');
    meltState = 'PAID';
    await coco.ensureSubscriptions();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(requests).toEqual([]);
    expect(socketRequests).toEqual([]);
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
  });

  it('preserves enabled owners without rerunning their startup discovery', async () => {
    await openSession({
      watchers: { meltQuoteWatcher: {} },
      processors: { meltSettlementProcessor: {} },
    });

    // Records arrive without a live event, after both startup scans. Repair must not discover them.
    await seedMelt('PENDING');
    meltState = 'PAID';
    await coco.ensureSubscriptions();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(requests).toEqual([]);
    expect(socketRequests).toEqual([]);
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');

    // A normal committed event still reaches the already-enabled processor and watcher.
    const completed = new Promise<void>((resolve) => coco.on('melt-op:finalized', () => resolve()));
    const operation = await executePendingMelt('new-melt');
    await completed;
    expect((await coco.ops.melt.get(operation.id))?.state).toBe('finalized');
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('pending');
    expect(requests).toEqual(['/v1/melt/bolt11', '/v1/melt/quote/bolt11/new-melt']);
  });

  it('leaves standalone Mint recovery independent of networking repair', async () => {
    const operation = await seedMint();
    await coco.ensureSubscriptions();
    expect((await coco.ops.mint.get(operation.id))?.state).toBe('pending');
    expect(requests).toEqual([]);
    await coco.ops.mint.recovery.run();
    expect((await coco.ops.mint.get(operation.id))?.state).toBe('finalized');
    expect(requests).toContain('/v1/mint/quote/bolt11/mint');
    expect(requests).toContain('/v1/mint/bolt11');
  });

  it('settles complete polling evidence with both owners enabled without refetching', async () => {
    await openSession({
      watchers: { meltQuoteWatcher: {} },
      processors: { meltSettlementProcessor: {} },
    });
    meltState = 'PAID';
    const completed = new Promise<void>((resolve) => coco.on('melt-op:finalized', () => resolve()));
    await executePendingMelt();
    await completed;
    await coco.dispose();
    expect((await coco.ops.melt.get('melt-op'))?.state).toBe('finalized');
    expectMeltRequests(1);
  });

  it('settles a single PAID observation initiated during pending publication', async () => {
    await openSession({ processors: { meltSettlementProcessor: {} } });
    meltState = 'PAID';
    const finalized = trackMeltFinalizations();
    const observed = Promise.withResolvers<string>();
    coco.once('melt-op:pending', async () => {
      const refresh = coco.quotes.melt.refresh({ mintUrl, quoteId: 'melt' });
      observed.resolve(refresh.then((quote) => quote.state));
      await refresh;
    });

    const [operation, state] = await Promise.all([executePendingMelt(), observed.promise]);
    expect(state).toBe('PAID');
    await coco.dispose();
    expect((await coco.ops.melt.get(operation.id))?.state).toBe('finalized');
    expect(finalized).toEqual([operation.id]);
    expect((await repo.proofRepository.getProofBySecret(mintUrl, 'melt-input'))?.state).toBe(
      'spent',
    );
    expectMeltRequests(1);
  });

  it.each(['PAID', 'PENDING'] as const)(
    'queues explicit refresh behind a background confirmation that returns %s',
    async (state) => {
      const { operation, respond } = await holdBackgroundConfirmation();
      const finalized = trackMeltFinalizations();
      meltState = 'PAID';
      const refreshing = coco.ops.melt.refresh(operation.id);
      try {
        await expectPending(refreshing);
      } finally {
        respond(Response.json(remoteMelt(state)));
      }

      expect((await refreshing).state).toBe('finalized');
      await coco.dispose();
      expect(finalized).toEqual([operation.id]);
      // Only a still-pending operation needs an additional explicit quote check.
      expectMeltRequests(state === 'PAID' ? 2 : 3);
    },
  );

  it('settles PAID evidence received during a failed background confirmation', async () => {
    const { operation, respond } = await holdBackgroundConfirmation();
    const finalized = trackMeltFinalizations();
    try {
      meltState = 'PAID';
      const paid = await coco.quotes.melt.refresh({ mintUrl, quoteId: operation.quoteId });
      expect(paid.state).toBe('PAID');
      expect((await coco.ops.melt.get(operation.id))?.state).toBe('pending');
    } finally {
      respond(failedMeltCheck());
    }

    await coco.dispose();
    expect((await coco.ops.melt.get(operation.id))?.state).toBe('finalized');
    expect((await repo.proofRepository.getProofBySecret(mintUrl, 'melt-input'))?.state).toBe(
      'spent',
    );
    expect(finalized).toEqual([operation.id]);
    expectMeltRequests(3);
  });

  it('drains PAID settlement queued behind a failing operation refresh on disposal', async () => {
    await openSession({ processors: { meltSettlementProcessor: {} } });
    const operation = await executePendingMelt();
    const failRefresh = await blockMeltRefresh(operation.id);
    let stopping: Promise<void>;
    const finalized = trackMeltFinalizations();

    try {
      meltState = 'PAID';
      const paid = await coco.quotes.melt.refresh({ mintUrl, quoteId: operation.quoteId });
      expect(paid.state).toBe('PAID');
      expect((await coco.ops.melt.get(operation.id))?.state).toBe('pending');
      expect(await repo.proofRepository.getProofBySecret(mintUrl, 'melt-input')).toMatchObject({
        state: 'inflight',
        usedByOperationId: operation.id,
      });
      stopping = coco.dispose();
      await expectPending(stopping);
    } finally {
      await failRefresh();
    }
    await stopping;
    expect((await coco.ops.melt.get(operation.id))?.state).toBe('finalized');
    expect(finalized).toEqual([operation.id]);
    expect((await repo.proofRepository.getProofBySecret(mintUrl, 'melt-input'))?.state).toBe(
      'spent',
    );
    expectMeltRequests(2);
  });

  it('deduplicates terminal events from overlapping runtime observations', async () => {
    await openSession({ processors: { meltSettlementProcessor: {} } });
    const operation = await executePendingMelt();
    const finalized = trackMeltFinalizations();
    meltState = 'PAID';
    await Promise.all([
      coco.quotes.melt.refresh({ mintUrl, quoteId: operation.quoteId }),
      coco.quotes.melt.refresh({ mintUrl, quoteId: operation.quoteId }),
    ]);
    await coco.dispose();
    expect((await coco.ops.melt.get(operation.id))?.state).toBe('finalized');
    expect(finalized).toEqual([operation.id]);
    expectMeltRequests(2);
  });

  it('handles newly pending Melts when startup discovery is disabled', async () => {
    await openSession({
      processors: {
        meltSettlementProcessor: { initializeExistingPendingOperationsOnStart: false },
      },
    });
    const quote = meltQuoteFromBolt11Response(mintUrl, {
      ...remoteMelt('UNPAID'),
      amount: Amount.from(1),
      fee_reserve: Amount.zero(),
    });
    await repo.meltQuoteRepository.upsertMeltQuote(quote);
    await repo.proofRepository.saveProofs(mintUrl, [
      {
        id: keysetId,
        amount: Amount.from(1),
        C: keys['1'],
        secret: 'live-melt',
        mintUrl,
        unit: 'sat',
        state: 'ready',
      },
    ]);
    const operation = await coco.ops.melt.prepare({ quote });
    expect((await coco.ops.melt.execute(operation.id)).state).toBe('pending');
    meltState = 'PAID';
    await coco.quotes.melt.refresh({ mintUrl, quoteId: 'melt' });
    await coco.dispose();
    expect((await coco.ops.melt.get(operation.id))?.state).toBe('finalized');
    expect(requests).toEqual(['/v1/swap', '/v1/melt/bolt11', '/v1/melt/quote/bolt11/melt']);
  });

  it('keeps explicit operation refresh available with both owners disabled', async () => {
    await seedMelt('PAID', true);
    meltState = 'PAID';
    expect((await coco.ops.melt.refresh('melt-op')).state).toBe('finalized');
    expect(requests).toEqual(['/v1/melt/quote/bolt11/melt']);
  });

  it('refreshes incomplete paid evidence before explicit Melt finalization', async () => {
    const operation = await seedMelt('PAID', true);
    meltState = 'PAID';
    await coco.ops.melt.finalize(operation.id);

    expect(requests).toEqual(['/v1/melt/quote/bolt11/melt']);
    expect((await coco.quotes.melt.get(operation))?.change).toEqual([]);
    expect((await coco.ops.melt.get(operation.id))?.state).toBe('finalized');
    expect((await repo.proofRepository.getProofBySecret(mintUrl, 'melt-input'))?.state).toBe(
      'spent',
    );
  });

  it('finalizes an on-chain Melt without inventing an outpoint', async () => {
    const snapshot = {
      quote: 'melt',
      request: 'bc1qtest',
      amount: Amount.from(1),
      unit: 'sat',
      expiry: 9_999_999_999,
      fee_options: [{ fee_index: 7, fee_reserve: Amount.zero(), estimated_blocks: 3 }],
      selected_fee_index: 7,
      outpoint: null,
    };
    const operation = await persistMelt(
      meltQuoteFromOnchainResponse(mintUrl, { ...snapshot, state: 'PENDING' }),
      { address: snapshot.request, amountSats: snapshot.amount, feeIndex: 7 },
      'pending',
    );
    meltChecks.push(() => new Response(JSONInt.stringify({ ...snapshot, state: 'PAID' })));

    await coco.ops.melt.finalize(operation.id);

    expect(requests).toEqual(['/v1/melt/quote/onchain/melt']);
    const finalized = await coco.ops.melt.get(operation.id);
    if (finalized?.state !== 'finalized') throw new Error('Expected a finalized on-chain Melt');
    expect(finalized.finalizedData).toBeUndefined();
  });

  it('ignores a legacy ISSUED import after a timestamped paid Mint Quote', async () => {
    const quote = { ...remoteMint('PAID'), amount: Amount.from(1) };
    const updates: string[] = [];
    coco.on('mint-quote:updated', ({ quote }) => {
      if (quote.method === 'bolt11') updates.push(quote.state);
    });
    const paid = await coco.quotes.mint.import({
      mintUrl,
      method: 'bolt11',
      quote: { ...quote, amount_paid: quote.amount, amount_issued: Amount.zero(), updated_at: 21 },
    });
    await coco.quotes.mint.import({
      mintUrl,
      method: 'bolt11',
      quote: { ...quote, state: 'ISSUED' },
    });

    const stored = await coco.quotes.mint.get(paid);
    expect(stored?.amountPaid.equals(quote.amount)).toBe(true);
    expect(stored?.amountIssued.isZero()).toBe(true);
    expect(stored?.remoteUpdatedAt).toBe(21);
    expect(updates).toEqual(['PAID']);
  });

  it.each([
    ['PAID', true],
    ['PAID', false],
    ['ISSUED', true],
    ['ISSUED', false],
  ] as const)(
    'discovers pending Mint operations with cached %s quotes (batching %s)',
    async (state, batchMintQuotes) => {
      await openSession({
        processors: { mintOperationProcessor: { batchMintQuotes, processIntervalMs: 20 } },
      });
      const operation = await seedMint();
      mintState = state;
      // Restored proofs must still be unspent for the ISSUED path.
      proofState = 'UNSPENT';
      await coco.quotes.mint.import({
        mintUrl,
        method: 'bolt11',
        quote: { ...remoteMint(state), amount: Amount.from(1) },
      });
      await coco.waitForMintOperationProcessor();
      expect((await coco.ops.mint.get(operation.id))?.state).toBe('finalized');
      expect(
        (await repo.proofRepository.getProofsByOperationId(mintUrl, operation.id)).some(
          (p) => p.state === 'ready',
        ),
      ).toBe(true);
      expect(requests.some((path) => path.startsWith('/v1/mint/quote/'))).toBe(false);
    },
  );

  function notifySpent(subscription: WsRequest, secret: string, id = keysetId) {
    receiveSocketMessage({
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'subscribe',
        params: {
          subId: subscription.params.subId,
          payload: { Y: computeYHex({ id, secret }), state: 'SPENT' },
        },
      }),
    });
  }

  describe.each(['WebSocket', 'polling fallback'])('mixed pending Send via %s', (transport) => {
    it.each(['01', '02'])(
      'bootstraps both filters and finalizes with %s spent first',
      async (firstVersion) => {
        const legacy = { id: keysetId, secret: 'legacy', C: keys['1'], amount: Amount.from(1) };
        const proofs = [legacy, v3Proofs().bearer].map((proof) => ({
          ...proof,
          mintUrl,
          unit: 'sat',
          state: 'inflight' as const,
          usedByOperationId: 'mixed',
        }));
        await repo.proofRepository.saveProofs(mintUrl, proofs);
        await repo.sendOperationRepository.create(pendingSend('mixed', proofs));
        proofState = 'UNSPENT';
        const polling = transport === 'polling fallback';
        if (polling) {
          sessionConfig.webSocketFactory = () => {
            throw new Error('Socket unavailable');
          };
          sessionConfig.subscriptions = { fastPollingIntervalMs: 20 };
        }
        await openSession({ watchers: { proofStateWatcher: {} } });
        const ys = computeYHexForProofs(proofs);
        expect(ys.map((y) => y.length)).toEqual([66, 96]);
        const subscription = polling ? undefined : await subscribed;
        if (subscription) {
          expect(subscription.params).toMatchObject({
            kind: 'proof_state',
            filters: expect.arrayContaining(ys),
          });
          // A legacy hash for the same secret is unrelated to the v3 proof.
          notifySpent(subscription, proofs[1]!.secret);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(
            (await repo.proofRepository.getProofBySecret(mintUrl, proofs[1]!.secret))?.state,
          ).toBe('inflight');
        }
        const spend = (index: number) => {
          const proof = proofs[index]!;
          if (subscription) notifySpent(subscription, proof.secret, proof.id);
          else spentYs.add(ys[index]!);
        };
        const first = firstVersion === '01' ? 0 : 1;
        const observed = deferred();
        coco.on('proofs:state-changed', ({ secrets, state }) => {
          if (state === 'spent' && secrets.includes(proofs[first]!.secret)) observed.resolve();
        });
        spend(first);
        await observed.promise;
        expect((await coco.ops.send.get('mixed'))?.state).toBe('pending');
        expect(
          (await repo.proofRepository.getProofBySecret(mintUrl, proofs[1 - first]!.secret))?.state,
        ).toBe('inflight');
        const finalized = deferred();
        coco.once('send:finalized', () => finalized.resolve());
        spend(1 - first);
        await finalized.promise;
        expect((await coco.ops.send.get('mixed'))?.state).toBe('finalized');
        for (const proof of proofs)
          expect((await repo.proofRepository.getProofBySecret(mintUrl, proof.secret))?.state).toBe(
            'spent',
          );
        if (polling) {
          expect(socketRequests).toHaveLength(0);
          expect(proofChecks).toContainEqual(expect.arrayContaining(ys));
        }
      },
    );
  });

  async function watchPendingSend(secrets: string[]) {
    const proofs = secrets.map((secret) => ({
      id: keysetId,
      amount: Amount.from(1),
      C: keys['1'],
      secret,
      mintUrl,
      unit: 'sat',
      state: 'inflight' as const,
      usedByOperationId: 'pending-send',
    }));
    await repo.proofRepository.saveProofs(mintUrl, proofs);
    await repo.sendOperationRepository.create(pendingSend('pending-send', proofs));
    // Startup checks leave both proofs inflight, so the real watcher acquires a subscription.
    proofState = 'UNSPENT';
    await openSession({ watchers: { proofStateWatcher: {} } });
    const subscription = await subscribed;
    // Subscription setup commits its local bookkeeping after the wire request is sent.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return subscription;
  }

  it('delivers repeated SPENT observations to a subscriber sharing a single proof watch', async () => {
    const subscription = await watchPendingSend(['shared']);
    const y = computeYHex({ id: keysetId, secret: 'shared' });
    const observed: string[] = [];
    const handle = await coco.subscriptions.subscribe<{ Y: string; state: string }>(
      mintUrl,
      'proof_state',
      [y],
      ({ Y, state }) => {
        if (state === 'SPENT') observed.push(Y);
      },
    );
    expect(handle.subId).toBe(subscription.params.subId);
    const finalized = deferred();
    coco.once('send:finalized', () => finalized.resolve());
    notifySpent(subscription, 'shared');
    notifySpent(subscription, 'shared');
    await finalized.promise;
    expect(observed).toEqual([y, y]);
    await handle.unsubscribe();
  });

  it('retains overlapping SPENT evidence after a failed write and finalizes once', async () => {
    const subscription = await watchPendingSend(['first', 'last']);
    const finalized = deferred();
    const completions: string[] = [];
    coco.on('send:finalized', ({ operationId }) => {
      completions.push(operationId);
      finalized.resolve();
    });
    const applying = deferred();
    const resume = deferred();
    const original = repo.withTransaction.bind(repo);
    repo.withTransaction = async () => {
      repo.withTransaction = original;
      applying.resolve();
      await resume.promise;
      throw new Error('Temporary storage failure');
    };
    notifySpent(subscription, 'first');
    await applying.promise;
    notifySpent(subscription, 'first');
    notifySpent(subscription, 'last');
    resume.resolve();
    await finalized.promise;
    expect(completions).toEqual(['pending-send']);
    expect((await coco.ops.send.get('pending-send'))?.state).toBe('finalized');
    for (const secret of ['first', 'last'])
      expect((await repo.proofRepository.getProofBySecret(mintUrl, secret))?.state).toBe('spent');
  });

  it('allows a proof-state listener to dispose and releases the wire subscription', async () => {
    const secrets = ['spent-before-shutdown', 'still-inflight-after-shutdown'];
    const subscription = await watchPendingSend(secrets);
    let eventsReceived = 0;
    const stopped = deferred();
    coco.on('proofs:state-changed', ({ state }) => {
      if (state !== 'spent') return;
      eventsReceived++;
      stopped.resolve(coco.dispose());
      return stopped.promise;
    });
    notifySpent(subscription, secrets[0]!);
    await stopped.promise;

    expect((await repo.proofRepository.getProofBySecret(mintUrl, secrets[0]!))?.state).toBe(
      'spent',
    );
    expect(
      socketRequests.filter(
        (request) =>
          request.method === 'unsubscribe' && request.params.subId === subscription.params.subId,
      ),
    ).toHaveLength(1);

    // A late notification must not change the remaining proof or publish another event.
    notifySpent(subscription, secrets[1]!);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await repo.proofRepository.getProofBySecret(mintUrl, secrets[1]!))?.state).toBe(
      'inflight',
    );
    expect(eventsReceived).toBe(1);
  });

  it('subscribes to Sends while legacy startup recovery waits without duplicate discovery checks', async () => {
    const input = {
      id: keysetId,
      amount: Amount.from(1),
      C: keys['1'],
      secret: 'legacy-input',
      mintUrl,
      unit: 'sat',
      state: 'spent' as const,
      usedByOperationId: 'legacy-send',
    };
    const inputs = [input, { ...input, secret: 'legacy-second-input' }];
    const outputs = ['legacy-first', 'legacy-last'].map((secret) => ({ ...input, secret }));
    const ordinary = {
      ...input,
      secret: 'ordinary-send-proof',
      state: 'inflight' as const,
      usedByOperationId: 'ordinary-send',
    };
    // Historical recovery retained the allocation and spent inputs, but no token or output rows.
    await repo.proofRepository.saveProofs(mintUrl, [...inputs, ordinary]);
    await repo.sendOperationRepository.create({
      ...pendingSend('legacy-send', inputs, outputs),
      method: 'p2pk',
      methodData: { pubkey: keys['1'] },
      revision: 0,
      token: undefined,
    });
    await repo.sendOperationRepository.create(pendingSend('ordinary-send', [ordinary]));

    const legacyYs = computeYHexForProofs(outputs);
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    let recoveryStarted!: () => void;
    const checking = new Promise<void>((resolve) => {
      recoveryStarted = resolve;
    });
    let legacySpent = false;
    const legacyChecks: string[][] = [];
    const fetchBoundary = globalThis.fetch;
    globalThis.fetch = (async (request, init) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      if (url.pathname !== '/v1/checkstate') return fetchBoundary(request, init);
      const { Ys } = JSON.parse(String(init?.body)) as { Ys: string[] };
      if (!Ys.some((y) => legacyYs.includes(y))) return fetchBoundary(request, init);
      legacyChecks.push(Ys);
      recoveryStarted();
      await recoveryGate;
      return Response.json({
        states: Ys.map((Y) => ({ Y, state: legacySpent ? 'SPENT' : 'UNSPENT' })),
      });
    }) as typeof fetch;
    proofState = 'UNSPENT';
    const opening = openSession({ watchers: { proofStateWatcher: {} } });
    try {
      await checking;
      // Let finite local discovery finish while every legacy HTTP check remains blocked.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const subscriptionFor = (secret: string) =>
        socketRequests.find(
          (request) =>
            request.method === 'subscribe' &&
            'filters' in request.params &&
            request.params.filters.includes(computeYHex({ id: keysetId, secret })),
        );
      const ordinarySubscription = subscriptionFor(ordinary.secret);
      expect(ordinarySubscription).toBeDefined();
      expect(subscriptionFor(outputs[0]!.secret)).toBeDefined();
      expect(subscriptionFor(outputs[1]!.secret)).toBeDefined();
      // One recovery check plus the hybrid transport's initial poll. Discovery adds no check.
      expect(legacyChecks).toHaveLength(2);

      const finalized: string[] = [];
      let ordinaryCompleted!: () => void;
      const ordinaryDone = new Promise<void>((resolve) => {
        ordinaryCompleted = resolve;
      });
      let legacyCompleted!: () => void;
      const legacyDone = new Promise<void>((resolve) => {
        legacyCompleted = resolve;
      });
      events.on('send:finalized', ({ operationId }) => {
        finalized.push(operationId);
        if (operationId === 'ordinary-send') ordinaryCompleted();
        if (operationId === 'legacy-send') legacyCompleted();
      });
      notifySpent(ordinarySubscription!, ordinary.secret);
      await ordinaryDone;
      expect((await repo.sendOperationRepository.getById('ordinary-send'))?.state).toBe(
        'finalized',
      );

      releaseRecovery();
      await opening;
      expect(legacyChecks).toHaveLength(2);
      expect((await coco.ops.send.get('legacy-send'))?.state).toBe('pending');

      // A later legacy observation still verifies the complete allocation before finalization.
      legacySpent = true;
      notifySpent(subscriptionFor(outputs[0]!.secret)!, outputs[0]!.secret);
      await legacyDone;
      expect(legacyChecks).toHaveLength(3);
      // cashu-ts shuffles the Ys of a state check, so compare them as a set.
      expect([...legacyChecks.at(-1)!].sort()).toEqual([...legacyYs].sort());
      expect((await coco.ops.send.get('legacy-send'))?.state).toBe('finalized');
      expect(finalized).toEqual(['ordinary-send', 'legacy-send']);
      for (const proof of inputs) {
        expect(
          (await repo.proofRepository.getProofBySecret(mintUrl, proof.secret))?.usedByOperationId,
        ).toBeUndefined();
      }
      expect(
        await repo.proofRepository.getProofsBySecrets(
          mintUrl,
          outputs.map((p) => p.secret),
        ),
      ).toEqual([]);
    } finally {
      releaseRecovery();
      await opening;
    }
  });

  it('allows a Send completion listener to dispose the session', async () => {
    await openSession({
      watchers: { proofStateWatcher: { watchExistingInflightOnStart: false } },
    });

    await repo.proofRepository.saveProofs(mintUrl, [
      {
        id: keysetId,
        amount: Amount.from(1),
        C: keys['1'],
        secret: 'stop-on-completion',
        mintUrl,
        unit: 'sat',
        state: 'ready',
      },
    ]);
    const operation = await coco.ops.send.prepare({ mintUrl, amount: 1 });
    const stopped = deferred();
    coco.once('send:finalized', () => {
      stopped.resolve(coco.dispose());
      return stopped.promise;
    });

    await coco.ops.send.execute(operation.id);
    await stopped.promise;

    expect((await coco.ops.send.get(operation.id))?.state).toBe('finalized');
    expect(requests).toEqual(['/v1/checkstate']);
  });

  it('reloads persisted startup evidence in a fresh Session with startup recovery', async () => {
    let directory: string | undefined;
    try {
      if (adapter === 'sqlite') {
        await coco.dispose();
        database!.close();
        directory = mkdtempSync(join(tmpdir(), 'coco-background-'));
        database = new Database(join(directory, 'wallet.db'));
        repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
        await repo.init();
      }
      await seedMelt('PAID');
      await coco.dispose();
      if (adapter === 'sqlite') {
        database!.close();
        database = new Database(join(directory!, 'wallet.db'));
        repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
        await repo.init();
      }
      coco = await initializeCoco({
        repo,
        seedGetter: async () => seed,
        ...disabledRuntime,
        processors: { ...disabledRuntime.processors, meltSettlementProcessor: {} },
      });
      await coco.dispose();
      expect((await coco.ops.melt.get('melt-op'))?.state).toBe('finalized');
      expect(requests).toEqual([]);
    } finally {
      if (directory) {
        await coco.dispose();
        database?.close();
        database = undefined;
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });
});
