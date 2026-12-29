import type {
  Manager,
  Logger,
  UnitAmountLike,
  MintQuote,
  CocoConfig,
  CoreEvents,
} from '@cashu/coco-core';
import type { Plugin, PluginContext } from '@cashu/coco-core/plugin';
import type { Repositories } from '@cashu/coco-core/adapter';
import {
  initializeCoco,
  getEncodedToken,
  ConsoleLogger,
  normalizeUnit,
  parseUnitAmount,
  getMintQuoteAvailableAmount,
} from '@cashu/coco-core';
import {
  HttpResponseError,
  JSONInt,
  Mint,
  MintOperationError,
  NetworkError,
  Wallet,
  OutputData,
  Amount,
  type AmountLike,
  type MintQuoteBolt11Response,
  type OutputConfig,
  type RequestFn,
  type RequestOptions,
  PaymentRequest,
  PaymentRequestTransportType,
  type MintKeys,
  type Token,
  type HasKeysetKeys,
  parseP2PKSecret,
  type Secret,
} from '@cashu/cashu-ts';
import { createFakeInvoice } from 'fake-bolt11';
import { runPaymentRequestFeeTests } from './paymentRequestFees.ts';
import { runPaymentRequestReceiveLifecycleTests } from './paymentRequestReceiveLifecycle.ts';
import { runP2pkReceiveTests } from './p2pkReceive.ts';

export type OutputDataFactory = (amount: AmountLike, keys: MintKeys | HasKeysetKeys) => OutputData;

export type IntegrationTestRunner = {
  describe(name: string, fn: () => void): void;
  it(name: string, fn: () => Promise<void> | void, timeout?: number): void;
  beforeEach(fn: () => Promise<void> | void): void;
  afterEach(fn: () => Promise<void> | void): void;
  expect: Expectation;
};

type Expectation = {
  (value: unknown): ExpectApi;
};

type ExpectApi = {
  toBe(value: unknown): void;
  toBeDefined(): void;
  toBeGreaterThan(value: number): void;
  toBeGreaterThanOrEqual(value: number): void;
  toBeLessThan(value: number): void;
  toBeLessThanOrEqual(value: number): void;
  toHaveLength(len: number): void;
  toContain(value: unknown): void;
  rejects: {
    toThrow(message?: string): Promise<void>;
  };
};

export type IntegrationTestOptions<TRepositories extends Repositories = Repositories> = {
  createRepositories: () => Promise<{
    repositories: TRepositories;
    dispose(): Promise<void>;
  }>;
  mintUrl: string;
  customUnit?: string;
  logger?: Logger;
  suiteName?: string;
};

type ManagerEventName = Parameters<Manager['on']>[0];

type SendHistoryUpdatedPayload = {
  entry: {
    type: string;
    state?: string;
    operationId?: string;
    quoteId?: string;
    amount?: Amount;
    token?: Token;
  };
};

type PreparedMintOperation = Awaited<ReturnType<Manager['ops']['mint']['prepare']>>;
type FinalizedReceiveEventPayload = {
  mintUrl: string;
  operation: Awaited<ReturnType<Manager['ops']['receive']['execute']>>;
};

const MINT_QUOTE_READY_TIMEOUT_MS = 20_000;
const MINT_QUOTE_READY_REFRESH_INTERVAL_MS = 250;

type FetchResponse = {
  ok: boolean;
  status: number;
  text(): Promise<string>;
};

declare function fetch(
  endpoint: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: unknown;
  },
): Promise<FetchResponse>;

function expectAmountEquals(
  expect: Expectation,
  actual: Amount | null | undefined,
  expected: AmountLike,
): void {
  expect(actual).toBeDefined();
  expect(actual!.equals(Amount.from(expected))).toBe(true);
}

// TODO: Revisit this shim once cashu-ts default browser requests are stable in Firefox/WebKit.
const testMintRequest: RequestFn = async <T>(options: RequestOptions): Promise<T> => {
  const {
    endpoint,
    requestBody,
    headers,
    onResponseMeta,
    requestTimeout,
    cached_endpoints,
    ttl,
    logger,
    ...init
  } = options;
  void onResponseMeta;
  void requestTimeout;
  void cached_endpoints;
  void ttl;
  void logger;

  // A string body was already serialized by cashu-ts (blind auth signs those bytes): send it as is.
  const body =
    requestBody === undefined || typeof requestBody === 'string'
      ? requestBody
      : JSONInt.stringify(requestBody);
  if (requestBody !== undefined && body === undefined) {
    throw new TypeError('Failed to serialize JSON body');
  }

  let response: FetchResponse;
  try {
    response = await fetch(endpoint, {
      method: init.method,
      signal: init.signal,
      headers: {
        Accept: 'application/json, text/plain, */*',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body,
    });
  } catch (error) {
    throw new NetworkError(error instanceof Error ? error.message : 'Network request failed');
  }

  const text = await response.text();
  const parseErrorData = (): Record<string, unknown> => {
    if (!text) return {};
    const parsed = JSONInt.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  };

  if (!response.ok) {
    let errorData: Record<string, unknown>;
    try {
      errorData = parseErrorData();
    } catch {
      errorData = { detail: text };
    }

    if (
      response.status === 400 &&
      typeof errorData.code === 'number' &&
      typeof errorData.detail === 'string'
    ) {
      throw new MintOperationError(errorData.code, errorData.detail);
    }

    const message =
      typeof errorData.error === 'string'
        ? errorData.error
        : typeof errorData.detail === 'string'
          ? errorData.detail
          : 'HTTP request failed';
    throw new HttpResponseError(message, response.status);
  }

  try {
    return (text ? JSONInt.parse(text) : {}) as T;
  } catch {
    throw new HttpResponseError('bad response', response.status);
  }
};

function createTestMint(mintUrl: string): Mint {
  return new Mint(mintUrl, { customRequest: testMintRequest });
}

type NutMethodSetting = {
  disabled?: boolean;
  methods?: Array<{
    method?: string;
    unit?: string;
  }>;
};

async function mintSupportsMethodUnit(
  manager: Manager,
  mintUrl: string,
  nut: 4 | 5,
  method: string,
  unit: string,
): Promise<boolean> {
  const info = await manager.mint.getMintInfo(mintUrl);
  const settings = (info as { nuts?: Record<string, NutMethodSetting | undefined> }).nuts?.[
    String(nut)
  ];

  if (!settings || settings.disabled || !Array.isArray(settings.methods)) {
    return false;
  }

  const normalizedUnit = normalizeUnit(unit);
  return settings.methods.some(
    (entry) => entry.method === method && normalizeUnit(entry.unit ?? 'sat') === normalizedUnit,
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForReusableQuoteAvailable(
  manager: Manager,
  mintUrl: string,
  quoteId: string,
  amount: UnitAmountLike,
  method: 'onchain' | 'bolt12',
): Promise<MintQuote<'onchain' | 'bolt12'>> {
  const requested = parseUnitAmount(amount).amount;
  let latest: MintQuote | undefined;

  for (let attempt = 0; attempt < 30; attempt++) {
    latest = await manager.quotes.mint.refresh({
      mintUrl,
      quoteId,
    });

    if (latest.method !== method) {
      throw new Error(`Expected ${method} quote, got ${latest.method}`);
    }

    if (getMintQuoteAvailableAmount(latest).greaterThanOrEqual(requested)) {
      return latest;
    }

    await delay(100);
  }

  throw new Error(
    `${method} quote ${quoteId} did not become funded enough for ${requested.toString()}; last observed available amount: ${
      latest && latest.method === method
        ? getMintQuoteAvailableAmount(latest).toString()
        : 'unknown'
    }`,
  );
}

const watcherTestSubscriptions = {
  slowPollingIntervalMs: 50,
  fastPollingIntervalMs: 50,
};

function waitForEvent<TPayload = unknown>(
  manager: Manager,
  event: ManagerEventName,
  predicate?: (payload: TPayload) => boolean,
): Promise<TPayload> {
  return new Promise((resolve) => {
    const off = manager.on(event, (payload) => {
      const typedPayload = payload as TPayload;
      if (predicate && !predicate(typedPayload)) {
        return;
      }
      off();
      resolve(typedPayload);
    });
  });
}

function waitForSendHistoryState(
  manager: Manager,
  state: string,
  options?: { operationId?: string; amount?: number },
): Promise<SendHistoryUpdatedPayload> {
  return waitForEvent<SendHistoryUpdatedPayload>(manager, 'history:updated', (payload) => {
    if (payload.entry.type !== 'send' || payload.entry.state !== state) {
      return false;
    }
    if (options?.operationId && payload.entry.operationId !== options.operationId) {
      return false;
    }
    if (
      options?.amount !== undefined &&
      !payload.entry.amount?.equals(Amount.from(options.amount))
    ) {
      return false;
    }
    return true;
  });
}

function waitForMeltHistoryState(
  manager: Manager,
  state: string,
  options?: { quoteId?: string; amount?: number },
): Promise<SendHistoryUpdatedPayload> {
  return waitForEvent<SendHistoryUpdatedPayload>(manager, 'history:updated', (payload) => {
    if (payload.entry.type !== 'melt' || payload.entry.state !== state) {
      return false;
    }
    if (options?.quoteId && payload.entry.quoteId !== options.quoteId) {
      return false;
    }
    if (
      options?.amount !== undefined &&
      !payload.entry.amount?.equals(Amount.from(options.amount))
    ) {
      return false;
    }
    return true;
  });
}

async function getMintTotalBalance(
  manager: Manager,
  mintUrl: string,
  unit = 'sat',
): Promise<number> {
  const balances = await manager.wallet.balances.byMint({ mintUrls: [mintUrl], units: [unit] });
  return balances[mintUrl]?.total.toNumber() ?? 0;
}

async function getMintSpendableBalance(
  manager: Manager,
  mintUrl: string,
  unit = 'sat',
): Promise<number> {
  const balances = await manager.wallet.balances.byMint({ mintUrls: [mintUrl], units: [unit] });
  return balances[mintUrl]?.spendable.toNumber() ?? 0;
}

async function prepareMintOperation(
  manager: Manager,
  mintUrl: string,
  amount: number,
  unit = 'sat',
) {
  const quote = await manager.quotes.mint.create({
    mintUrl,
    amount,
    unit,
    method: 'bolt11',
  });

  return manager.ops.mint.prepare({
    quote,
    amount,
  });
}

async function executeMintOperation(manager: Manager, operationId: string) {
  return manager.ops.mint.execute(operationId);
}

function isMintQuoteReady(quote: MintQuote | null | undefined): quote is MintQuote {
  if (quote?.method !== 'bolt11') {
    return false;
  }

  return quote.state === 'PAID' || quote.state === 'ISSUED';
}

async function awaitMintQuotesPaid(
  manager: Manager,
  mintUrl: string,
  quotes: readonly MintQuote[],
): Promise<void> {
  const deadline = Date.now() + MINT_QUOTE_READY_TIMEOUT_MS;
  for (const { quoteId } of quotes) {
    while (!isMintQuoteReady(await manager.quotes.mint.refresh({ mintUrl, quoteId }))) {
      if (Date.now() > deadline) throw new Error(`Mint quote ${quoteId} was not paid in time`);
      await new Promise((resolve) => setTimeout(resolve, MINT_QUOTE_READY_REFRESH_INTERVAL_MS));
    }
  }
}

async function getMintQuoteForOperation(
  manager: Manager,
  operation: PreparedMintOperation,
): Promise<MintQuote | null> {
  return manager.quotes.mint.get({
    mintUrl: operation.mintUrl,
    quoteId: operation.quoteId,
  });
}

async function awaitMintQuoteReadyFromEvents(
  manager: Manager,
  pendingMint: PreparedMintOperation,
): Promise<MintQuote> {
  const initialQuote = await getMintQuoteForOperation(manager, pendingMint);
  if (isMintQuoteReady(initialQuote)) {
    return initialQuote;
  }

  let off: (() => void) | undefined;
  let lastRefreshError: unknown;
  const readyEventPromise = new Promise<MintQuote>((resolve) => {
    off = manager.on('mint-quote:updated', (payload) => {
      if (
        payload.mintUrl !== pendingMint.mintUrl ||
        payload.quoteId !== pendingMint.quoteId ||
        !isMintQuoteReady(payload.quote)
      ) {
        return;
      }

      off?.();
      resolve(payload.quote);
    });
  });

  const deadline = Date.now() + MINT_QUOTE_READY_TIMEOUT_MS;

  try {
    while (Date.now() < deadline) {
      const latestQuote = await getMintQuoteForOperation(manager, pendingMint);
      if (isMintQuoteReady(latestQuote)) {
        return latestQuote;
      }

      try {
        const refreshedQuote = await manager.quotes.mint.refresh({
          mintUrl: pendingMint.mintUrl,
          quoteId: pendingMint.quoteId,
        });
        if (isMintQuoteReady(refreshedQuote)) {
          return refreshedQuote;
        }
      } catch (err) {
        lastRefreshError = err;
      }

      const remainingMs = Math.max(0, deadline - Date.now());
      const refreshDelayMs = Math.min(MINT_QUOTE_READY_REFRESH_INTERVAL_MS, remainingMs);
      const eventOrTick = await Promise.race([
        readyEventPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), refreshDelayMs)),
      ]);
      if (eventOrTick) {
        return eventOrTick;
      }
    }
  } finally {
    off?.();
  }

  throw new Error(`Mint quote ${pendingMint.quoteId} did not become ready`, {
    cause: lastRefreshError,
  });
}

async function mintAmount(manager: Manager, mintUrl: string, amount: number, unit = 'sat') {
  const pendingMint = await prepareMintOperation(manager, mintUrl, amount, unit);
  await awaitMintQuoteReadyFromEvents(manager, pendingMint);
  await executeMintOperation(manager, pendingMint.id);
  return pendingMint;
}

async function createMeltQuote(manager: Manager, mintUrl: string, invoice: string, unit = 'sat') {
  return manager.quotes.melt.create({
    mintUrl,
    method: 'bolt11',
    methodData: { invoice },
    unit,
  });
}

async function prepareMeltOperation(
  manager: Manager,
  mintUrl: string,
  invoice: string,
  unit = 'sat',
) {
  const quote = await createMeltQuote(manager, mintUrl, invoice, unit);
  return manager.ops.melt.prepare({
    quote: {
      mintUrl: quote.mintUrl,
      method: 'bolt11',
      quoteId: quote.quoteId,
    },
  });
}

export async function runIntegrationTests<TRepositories extends Repositories = Repositories>(
  options: IntegrationTestOptions<TRepositories>,
  runner: IntegrationTestRunner,
): Promise<void> {
  const { describe, it, beforeEach, afterEach, expect } = runner;
  const { createRepositories, mintUrl, logger, suiteName = 'Integration Tests' } = options;
  const customUnit = options.customUnit ? normalizeUnit(options.customUnit) : undefined;
  const testUnit = customUnit ?? 'sat';
  const testAmount = (amount: number): UnitAmountLike =>
    testUnit === 'sat' ? amount : { amount, unit: testUnit };

  describe(suiteName, () => {
    let mgr: Manager | undefined;
    let seedGetter: () => Promise<Uint8Array>;

    const createSeedGetter = async () => {
      const seed = crypto.getRandomValues(new Uint8Array(64));
      return async () => seed;
    };

    beforeEach(async () => {
      seedGetter = await createSeedGetter();
    });

    afterEach(async () => {
      if (mgr) {
        await mgr.dispose();
        mgr = undefined;
      }
    });

    describe('Mint Management', () => {
      it('should add a mint and fetch mint info', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const { mint, keysets } = await mgr.mint.addMint(mintUrl, { trusted: true });
          expect(mint.mintUrl).toBe(mintUrl);
          expect(keysets.length).toBeGreaterThan(0);

          const mintInfo = await mgr.mint.getMintInfo(mintUrl);
          expect(mintInfo.pubkey).toBeDefined();
          expect(mintInfo.version).toBeDefined();

          const isKnown = await mgr.mint.isTrustedMint(mintUrl);
          expect(isKnown).toBe(true);

          const allMints = await mgr.mint.getAllMints();
          expect(allMints).toHaveLength(1);
          expect(allMints[0]?.mintUrl).toBe(mintUrl);

          const trustedMints = await mgr.mint.getAllTrustedMints();
          expect(trustedMints).toHaveLength(1);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should handle trust and untrust operations', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          await mgr.mint.addMint(mintUrl, { trusted: false });
          expect(await mgr.mint.isTrustedMint(mintUrl)).toBe(false);

          await mgr.mint.trustMint(mintUrl);
          expect(await mgr.mint.isTrustedMint(mintUrl)).toBe(true);

          await mgr.mint.untrustMint(mintUrl);
          expect(await mgr.mint.isTrustedMint(mintUrl)).toBe(false);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should emit mint:added event', async () => {
        const { repositories, dispose } = await createRepositories();
        let session: Manager | undefined;
        try {
          session = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const additions: CoreEvents['mint:added'][] = [];
          session.on('mint:added', (payload) => {
            additions.push(payload);
          });

          await session.mint.addMint(mintUrl, { trusted: true });
          expect(additions).toHaveLength(1);
          expect(additions[0]!.mint.mintUrl).toBe(mintUrl);
          expect(additions[0]!.keysets.length).toBeGreaterThan(0);

          await mintAmount(session, mintUrl, 50, testUnit);
          expect(additions).toHaveLength(1);
        } finally {
          await session?.dispose();
          await dispose();
        }
      });
    });

    describe('Mint Quote Workflow', () => {
      it('resumes an imported unlocked quote through a plugin after restart', async () => {
        const { repositories, dispose } = await createRepositories();
        let pluginCtx!: PluginContext;
        const plugin: Plugin = {
          name: 'external-quote-sync',
          onInit(ctx) {
            pluginCtx = ctx;
          },
        };
        const open = () =>
          initializeCoco({
            repo: repositories,
            seedGetter,
            plugins: [plugin],
            watchers: { mintOperationWatcher: { disabled: true } },
            processors: { mintOperationProcessor: { disabled: true } },
          });
        try {
          const external = await createTestMint(mintUrl).createMintQuoteBolt11({
            amount: Amount.from(21),
            unit: testUnit,
          });
          mgr = await open();
          await pluginCtx.mint.addMint(mintUrl, { trusted: true });
          expect(await pluginCtx.mint.isTrustedMint(mintUrl)).toBe(true);
          const quote = await pluginCtx.quotes.mint.import({
            mintUrl,
            method: 'bolt11',
            quote: external,
          });
          const pending = await pluginCtx.ops.mint.prepare({ quote, amount: 21 });
          await awaitMintQuotesPaid(mgr, mintUrl, [quote]);
          await mgr.dispose();

          mgr = await open();
          const stored = await pluginCtx.quotes.mint.get({ mintUrl, quoteId: external.quote });
          expect(stored?.quoteId).toBe(external.quote);
          expect(Boolean(stored?.pubkey)).toBe(false);
          const existing = await pluginCtx.ops.mint.listByQuote({
            mintUrl,
            quoteId: external.quote,
          });
          expect(existing).toHaveLength(1);
          expect(existing[0]?.id).toBe(pending.id);
          const claimed = await pluginCtx.ops.mint.execute(existing[0]!.id);
          expect(claimed.state).toBe('finalized');
          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBe(21);
        } finally {
          await mgr?.dispose();
          mgr = undefined;
          await dispose();
        }
      }, 30000);

      it('should create and redeem a mint quote manually', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            processors: {
              mintOperationProcessor: {
                disabled: true,
              },
            },
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBe(0);

          const pendingEventPromise = waitForEvent<{
            mintUrl: string;
            operationId: string;
            operation: { quoteId: string };
          }>(mgr!, 'mint-op:pending');
          const pendingMint = await prepareMintOperation(mgr!, mintUrl, 100, testUnit);
          expect(pendingMint.quoteId).toBeDefined();
          expect(pendingMint.request).toBeDefined();
          expectAmountEquals(expect, pendingMint.amount, 100);

          const pendingEvent = await pendingEventPromise;
          expect(pendingEvent.mintUrl).toBe(mintUrl);
          expect(pendingEvent.operation.quoteId).toBe(pendingMint.quoteId);

          const paidQuote = await awaitMintQuoteReadyFromEvents(mgr!, pendingMint);
          expect(paidQuote?.quoteId).toBe(pendingMint.quoteId);
          expect(paidQuote?.state).toBe('PAID');

          const finalizedEventPromise = waitForEvent<{
            mintUrl: string;
            operationId: string;
            operation: { quoteId?: string };
          }>(mgr!, 'mint-op:finalized', (payload) => payload.operationId === pendingMint.id);

          await executeMintOperation(mgr!, pendingMint.id);

          const finalizedEvent = await finalizedEventPromise;
          expect(finalizedEvent.mintUrl).toBe(mintUrl);
          expect(finalizedEvent.operation.quoteId).toBe(pendingMint.quoteId);

          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBeGreaterThanOrEqual(100);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should claim locked and unlocked quotes in one NUT-29 batch with one optimised output set', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            processors: { mintOperationProcessor: { disabled: true } },
          });
          await mgr.mint.addMint(mintUrl, { trusted: true });
          const create = (locked: boolean) =>
            mgr!.quotes.mint.create({
              mintUrl,
              amount: 21,
              unit: testUnit,
              method: 'bolt11',
              locked,
            });
          const quotes = [await create(true), await create(false), await create(true)];
          expect(Boolean(quotes[0]!.pubkey)).toBe(true);
          expect(Boolean(quotes[1]!.pubkey)).toBe(false);
          expect(Boolean(quotes[2]!.pubkey)).toBe(true);
          await awaitMintQuotesPaid(mgr, mintUrl, quotes);

          const operation = await mgr.ops.mint.batch.execute({
            mintUrl,
            method: 'bolt11',
            members: quotes.map(({ quoteId }) => ({ quoteId })),
          });

          expect(operation.state).toBe('finalized');
          // Three separate splits of 21 (16 + 4 + 1) would need nine outputs.
          expect(operation.outputData.keep).toHaveLength(6);
          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBe(63);
          const observed = await mgr.quotes.mint.refresh({ mintUrl, quoteId: quotes[0]!.quoteId });
          expect(observed.state).toBe('ISSUED');
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
        // The Manager's limiter allows a burst of 20 requests, then one every 3 seconds.
      }, 20000);

      it('should claim quotes with distinct default locks after restart as one Batch Mint Operation', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            processors: { mintOperationProcessor: { disabled: true } },
          });
          await mgr.mint.addMint(mintUrl, { trusted: true });
          const quotes = [];
          for (let index = 0; index < 3; index += 1) {
            quotes.push(
              await mgr.quotes.mint.create({
                mintUrl,
                amount: 21,
                unit: testUnit,
                method: 'bolt11',
              }),
            );
          }
          expect(new Set(quotes.map(({ pubkey }) => pubkey)).size).toBe(3);
          await awaitMintQuotesPaid(mgr, mintUrl, quotes);

          await mgr.dispose();
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            processors: { mintOperationProcessor: { processIntervalMs: 20 } },
          });
          await mgr.waitForMintOperationProcessor();

          const batchIds = new Set<string>();
          for (const { quoteId, pubkey } of quotes) {
            if (!pubkey) throw new Error('Expected a NUT-20 lock on each new BOLT11 quote');
            expect((await mgr.quotes.mint.get({ mintUrl, quoteId }))?.pubkey).toBe(pubkey);
            const key = await repositories.keyRingRepository.getPersistedKeyPair(
              pubkey,
              'nut20_mint_quote',
            );
            expect(key?.derivationIndex).toBeDefined();
            const [batch, ...others] = await mgr.ops.mint.batch.listByQuote({ mintUrl, quoteId });
            expect(others).toHaveLength(0);
            expect(batch?.state).toBe('finalized');
            batchIds.add(batch!.id);
            expect(await mgr.ops.mint.listByQuote({ mintUrl, quoteId })).toHaveLength(0);
          }
          expect(batchIds.size).toBe(1);
          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBe(63);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should use events API to await mint quote paid', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            processors: {
              mintOperationProcessor: {
                disabled: true,
              },
            },
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          const pendingMint = await prepareMintOperation(mgr!, mintUrl, 50, testUnit);

          const paidQuote = await awaitMintQuoteReadyFromEvents(mgr!, pendingMint);
          expect(paidQuote?.quoteId).toBe(pendingMint.quoteId);
          await executeMintOperation(mgr!, pendingMint.id);

          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBeGreaterThanOrEqual(50);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should redeem a funded onchain mint quote when onchain minting is advertised', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            processors: {
              mintOperationProcessor: {
                disabled: true,
              },
            },
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          if (!(await mintSupportsMethodUnit(mgr, mintUrl, 4, 'onchain', testUnit))) {
            return;
          }

          const quote = await mgr.quotes.mint.create({
            mintUrl,
            method: 'onchain',
            unit: testUnit,
          });

          expect(quote.method).toBe('onchain');
          if (quote.method !== 'onchain') {
            throw new Error(`Expected onchain quote, got ${quote.method}`);
          }

          expect(quote.reusable).toBe(true);
          expect(quote.request).toBeDefined();
          expect(quote.quoteData.pubkey).toBeDefined();
          expectAmountEquals(expect, quote.amountPaid, 0);
          expectAmountEquals(expect, quote.amountIssued, 0);

          const fundedQuote = await waitForReusableQuoteAvailable(
            mgr,
            mintUrl,
            quote.quoteId,
            testAmount(12),
            'onchain',
          );
          expect(fundedQuote.quoteId).toBe(quote.quoteId);
          expectAmountEquals(expect, fundedQuote.amountIssued, 0);
          expect(getMintQuoteAvailableAmount(fundedQuote).greaterThanOrEqual(Amount.from(12))).toBe(
            true,
          );

          const pending = await mgr.ops.mint.prepare({
            quote,
            amount: 12,
          });

          expect(pending.method).toBe('onchain');
          expect(pending.quoteId).toBe(quote.quoteId);
          expect(pending.state).toBe('pending');
          expectAmountEquals(expect, pending.amount, 12);

          const finalized = await mgr.ops.mint.execute(pending.id);
          expect(finalized.state).toBe('finalized');
          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBeGreaterThanOrEqual(12);

          const storedQuote = await repositories.mintQuoteRepository.getMintQuote(
            mintUrl,
            'onchain',
            quote.quoteId,
          );
          expect(storedQuote?.quoteId).toBe(quote.quoteId);
          if (storedQuote?.method !== 'onchain') {
            throw new Error('Expected stored onchain quote');
          }
          expect(storedQuote.reusable).toBe(true);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should redeem multiple withdrawals from one funded onchain mint quote', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            processors: {
              mintOperationProcessor: {
                disabled: true,
              },
            },
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          if (!(await mintSupportsMethodUnit(mgr, mintUrl, 4, 'onchain', testUnit))) {
            return;
          }

          const quote = await mgr.quotes.mint.create({
            mintUrl,
            method: 'onchain',
            unit: testUnit,
          });
          if (quote.method !== 'onchain') {
            throw new Error(`Expected onchain quote, got ${quote.method}`);
          }

          await waitForReusableQuoteAvailable(
            mgr,
            mintUrl,
            quote.quoteId,
            testAmount(12),
            'onchain',
          );

          const first = await mgr.ops.mint.prepare({
            quote,
            amount: 7,
          });
          const second = await mgr.ops.mint.prepare({
            quote,
            amount: 5,
          });

          expect(first.quoteId).toBe(quote.quoteId);
          expect(second.quoteId).toBe(quote.quoteId);
          const siblings = await repositories.mintOperationRepository.getByQuoteId(
            mintUrl,
            'onchain',
            quote.quoteId,
          );
          expect(siblings).toHaveLength(2);

          const finalizedFirst = await mgr.ops.mint.execute(first.id);
          const finalizedSecond = await mgr.ops.mint.execute(second.id);

          expect(finalizedFirst.state).toBe('finalized');
          expect(finalizedSecond.state).toBe('finalized');
          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBeGreaterThanOrEqual(12);

          const storedQuote = await repositories.mintQuoteRepository.getMintQuote(
            mintUrl,
            'onchain',
            quote.quoteId,
          );
          if (storedQuote?.method !== 'onchain') {
            throw new Error('Expected stored onchain quote');
          }
          expect(storedQuote.reusable).toBe(true);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });
    });

    if (customUnit) {
      describe('Custom Unit Wallet Operations', () => {
        let repositoriesDispose: (() => Promise<void>) | undefined;
        let repositories: Repositories | undefined;

        beforeEach(async () => {
          const created = await createRepositories();
          repositories = created.repositories;
          repositoriesDispose = created.dispose;
          mgr = await initializeCoco({
            repo: created.repositories,
            seedGetter,
            logger,
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });
        });

        afterEach(async () => {
          if (repositoriesDispose) {
            await repositoriesDispose();
            repositoriesDispose = undefined;
          }
          repositories = undefined;
        });

        it('should mint, send, and receive custom-unit tokens without falling back to sat', async () => {
          await mintAmount(mgr!, mintUrl, 200, customUnit);

          const customBalance = await getMintSpendableBalance(mgr!, mintUrl, customUnit);
          expect(customBalance).toBeGreaterThanOrEqual(200);

          const satBalance = await getMintSpendableBalance(mgr!, mintUrl, 'sat');
          expect(satBalance).toBe(0);

          const preparedSend = await mgr!.ops.send.prepare({
            mintUrl,
            amount: { amount: 50, unit: customUnit },
          });
          expect(preparedSend.unit).toBe(customUnit);

          const { operation, token } = await mgr!.ops.send.execute(preparedSend.id);
          expect(operation.unit).toBe(customUnit);
          expect(token.unit).toBe(customUnit);

          const spendableAfterSend = await getMintSpendableBalance(mgr!, mintUrl, customUnit);
          expect(spendableAfterSend).toBeLessThan(customBalance);

          const preparedReceive = await mgr!.ops.receive.prepare({ token });
          expect(preparedReceive.unit).toBe(customUnit);

          const finalizedReceive = await mgr!.ops.receive.execute(preparedReceive.id);
          expect(finalizedReceive.unit).toBe(customUnit);

          const spendableAfterReceive = await getMintSpendableBalance(mgr!, mintUrl, customUnit);
          expect(spendableAfterReceive).toBeGreaterThan(spendableAfterSend);
        });

        it('should not cross-fund custom-unit sends with sat proofs', async () => {
          await mintAmount(mgr!, mintUrl, 100, 'sat');
          await mintAmount(mgr!, mintUrl, 10, customUnit);

          await expect(
            mgr!.ops.send.prepare({
              mintUrl,
              amount: { amount: 50, unit: customUnit },
            }),
          ).rejects.toThrow();
        });

        it('should prepare custom-unit melt operations and persist the unit', async () => {
          await mintAmount(mgr!, mintUrl, 200, customUnit);

          const invoice = createFakeInvoice(20);
          const prepared = await prepareMeltOperation(mgr!, mintUrl, invoice, customUnit);

          expect(prepared.unit).toBe(customUnit);
          expect(prepared.quoteId).toBeDefined();

          const stored = await repositories!.meltOperationRepository.getById(prepared.id);
          expect(stored?.unit).toBe(customUnit);
        });

        it('should preserve custom-unit proofs and operations across manager restart', async () => {
          await mintAmount(mgr!, mintUrl, 200, customUnit);

          const preparedSend = await mgr!.ops.send.prepare({
            mintUrl,
            amount: { amount: 25, unit: customUnit },
          });
          await mgr!.dispose();

          mgr = await initializeCoco({
            repo: repositories!,
            seedGetter,
            logger,
          });

          const restoredSend = await mgr.ops.send.get(preparedSend.id);
          expect(restoredSend?.unit).toBe(customUnit);

          const balanceAfterRestart = await getMintSpendableBalance(mgr, mintUrl, customUnit);
          expect(balanceAfterRestart).toBeGreaterThan(0);
        });
      });
    }

    describe('Wallet Operations', () => {
      let repositoriesDispose: (() => Promise<void>) | undefined;

      beforeEach(async () => {
        const { repositories, dispose } = await createRepositories();
        repositoriesDispose = dispose;
        mgr = await initializeCoco({
          repo: repositories,
          seedGetter,
          logger,
        });

        await mgr.mint.addMint(mintUrl, { trusted: true });

        await mintAmount(mgr!, mintUrl, 200, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
      });

      it('should send tokens and update balance', async () => {
        const initialAmount = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(initialAmount).toBeGreaterThanOrEqual(200);

        const sendAmount = 50;
        const sendPendingPromise = new Promise((resolve) => {
          mgr!.once('send:pending', (payload) => {
            expect(payload.mintUrl).toBe(mintUrl);
            expect(payload.token.proofs.length).toBeGreaterThan(0);
            const tokenAmount = Amount.sum(payload.token.proofs.map((p) => p.amount)).toNumber();
            expect(tokenAmount).toBeGreaterThanOrEqual(sendAmount);
            resolve(payload);
          });
        });

        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);
        await sendPendingPromise;

        expect(token.mint).toBe(mintUrl);
        expect(token.proofs.length).toBeGreaterThan(0);

        const amountAfterSend = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(amountAfterSend).toBeLessThan(initialAmount);
      });

      it('should emit send:prepared and send:pending events', async () => {
        const sendAmount = 30;
        let preparedOperationId: string | undefined;

        const preparedPromise = new Promise((resolve) => {
          mgr!.once('send:prepared', (payload) => {
            expect(payload.mintUrl).toBe(mintUrl);
            expect(payload.operationId).toBeDefined();
            expect(payload.operation.state).toBe('prepared');
            preparedOperationId = payload.operationId;
            resolve(payload);
          });
        });

        const pendingPromise = new Promise((resolve) => {
          mgr!.once('send:pending', (payload) => {
            expect(payload.mintUrl).toBe(mintUrl);
            expect(payload.operationId).toBeDefined();
            expect(payload.operation.state).toBe('pending');
            expect(payload.token.proofs.length).toBeGreaterThan(0);
            resolve(payload);
          });
        });

        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        await mgr!.ops.send.execute(preparedSend.id);

        await preparedPromise;
        await pendingPromise;
      });

      it('should expose the ops api for send, receive, and melt workflows', async () => {
        expect(mgr!.ops.send).toBeDefined();
        expect(mgr!.ops.receive).toBeDefined();
        expect(mgr!.ops.melt).toBeDefined();
      });

      it('should receive tokens and update balance', async () => {
        const initialAmount = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        const sendAmount = 30;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);

        const amountAfterSend = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        const receivePromise = waitForEvent<FinalizedReceiveEventPayload>(
          mgr!,
          'receive-op:finalized',
          (payload) => {
            return payload.mintUrl === mintUrl && payload.operation.inputProofs.length > 0;
          },
        );

        await mgr!.wallet.receive(token);
        const payload = await receivePromise;
        expect(payload.mintUrl).toBe(mintUrl);
        expect(payload.operation.inputProofs.length).toBeGreaterThan(0);

        const amountAfterReceive = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(amountAfterReceive).toBeGreaterThan(amountAfterSend);
      });

      it('should orchestrate receive operation service and finalize operation', async () => {
        const sendAmount = 30;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);

        const preBalance = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        const prepOp = await mgr!.ops.receive.prepare({ token });

        const op = await mgr!.ops.receive.execute(prepOp.id);

        const tokenAmount = Amount.sum(token.proofs.map((proof) => proof.amount));
        expect(op.state).toBe('finalized');

        expect(await getMintSpendableBalance(mgr!, mintUrl, testUnit)).toBeGreaterThan(preBalance);

        expectAmountEquals(expect, op.amount, tokenAmount);
        expect(op.outputData).toBeDefined();
      });

      it('should receive tokens from encoded string', async () => {
        const sendAmount = 25;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);

        const encodedToken = getEncodedToken(token);

        const amountBeforeReceive = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        await mgr!.wallet.receive(encodedToken);

        const amountAfterReceive = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(amountAfterReceive).toBeGreaterThan(amountBeforeReceive);
      });

      it('should encode and decode tokens via wallet api', async () => {
        const sendAmount = 40;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);

        const encodedToken = mgr!.wallet.encodeToken(token);
        expect(encodedToken).toBeDefined();
        expect(encodedToken).toBe(getEncodedToken(token));

        const decodedToken = await mgr!.wallet.decodeToken(encodedToken);

        expect(decodedToken.mint).toBe(token.mint);
        expect(decodedToken.proofs).toHaveLength(token.proofs.length);

        const decodedAmount = Amount.sum(decodedToken.proofs.map((proof) => proof.amount));
        const tokenAmount = Amount.sum(token.proofs.map((proof) => proof.amount));
        expect(decodedAmount.equals(tokenAmount)).toBe(true);
      });

      it('should handle multiple send/receive operations', async () => {
        const initialAmount = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        const amounts = [10, 20, 15];
        const tokens: Token[] = [];

        for (const amount of amounts) {
          const preparedSend = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(amount) });
          const { token } = await mgr!.ops.send.execute(preparedSend.id);
          tokens.push(token);
        }

        const amountAfterSends = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(amountAfterSends).toBeLessThanOrEqual(
          initialAmount - amounts.reduce((a, b) => a + b, 0),
        );

        for (const token of tokens) {
          await mgr!.wallet.receive(token);
        }

        const finalAmount = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(finalAmount).toBeGreaterThanOrEqual(
          initialAmount - amounts.reduce((a, b) => a + b, 0),
        );
      });

      it('should reject receiving tokens from untrusted mint', async () => {
        const untrustedMintUrl = 'https://untrusted.example.com';
        const fakeToken: Token = {
          mint: untrustedMintUrl,
          proofs: [],
        };

        await expect(mgr!.wallet.receive(fakeToken)).rejects.toThrow();
      });
    });

    describe('Proof State Checks', () => {
      let proofRepository: Repositories['proofRepository'];
      let repositoriesDispose: (() => Promise<void>) | undefined;

      beforeEach(async () => {
        const { repositories, dispose } = await createRepositories();
        repositoriesDispose = dispose;
        proofRepository = repositories.proofRepository;
        mgr = await initializeCoco({
          repo: repositories,
          seedGetter,
          logger,
          watchers: {
            proofStateWatcher: {},
          },
        });

        await mgr.mint.addMint(mintUrl, { trusted: true });

        await mintAmount(mgr!, mintUrl, 200, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
      });

      it('should complete a claimed Send from its spent evidence', async () => {
        const sendAmount = 25;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);

        const beforeStates = await proofRepository.getProofsBySecrets(
          mintUrl,
          token.proofs.map((proof) => proof.secret),
        );
        expect(beforeStates.filter((proof) => proof.state === 'inflight').length).toBeGreaterThan(
          0,
        );

        // The proof watcher hands SPENT evidence for Send-owned proofs to the Send.
        const finalized = new Promise<void>((resolve) => {
          const off = mgr!.on('send:finalized', ({ operationId }) => {
            if (operationId !== preparedSend.id) return;
            off();
            resolve();
          });
        });
        await mgr!.wallet.receive(token);
        await finalized;

        expect((await mgr!.ops.send.get(preparedSend.id))?.state).toBe('finalized');
        const afterStates = await Promise.all(
          token.proofs.map((proof) => proofRepository.getProofBySecret(mintUrl, proof.secret)),
        );
        const spentCount = afterStates.filter((proof) => proof?.state === 'spent').length;
        expect(spentCount).toBe(token.proofs.length);
      }, 10000);
    });

    describe('Melt Quote Workflow', () => {
      let repositoriesDispose: (() => Promise<void>) | undefined;
      let repositories: Repositories | undefined;

      beforeEach(async () => {
        const created = await createRepositories();
        repositories = created.repositories;
        repositoriesDispose = created.dispose;
        mgr = await initializeCoco({
          repo: created.repositories,
          seedGetter,
          logger,
        });

        const { mint, keysets } = await mgr.mint.addMint(mintUrl, { trusted: true });

        await mintAmount(mgr!, mintUrl, 500, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
        repositories = undefined;
      });

      it('should prepare a melt operation with a persisted quote id', async () => {
        const invoice = createFakeInvoice(100);
        const prepared = await prepareMeltOperation(mgr!, mintUrl, invoice, testUnit);

        expect(prepared.quoteId).toBeDefined();
        expect(prepared.amount.toNumber()).toBeGreaterThan(0);
        expect(prepared.state).toBe('prepared');

        const stored = await repositories!.meltOperationRepository.getById(prepared.id);
        expect(stored).toBeDefined();
        expect((stored as { quoteId?: string } | null)?.quoteId).toBe(prepared.quoteId);
        expect(stored?.state).toBe('prepared');

        const byQuote = await mgr!.ops.melt.getByQuote({
          mintUrl,
          quoteId: prepared.quoteId,
        });
        expect(byQuote?.id).toBe(prepared.id);
      });

      it('should reject invalid melt preparation parameters', async () => {
        const invoice = createFakeInvoice(10);
        await expect(
          mgr!.quotes.melt.create({ mintUrl: '', method: 'bolt11', methodData: { invoice } }),
        ).rejects.toThrow();
        await expect(
          mgr!.quotes.melt.create({
            mintUrl,
            method: 'bolt11',
            methodData: { invoice: '' },
            unit: testUnit,
          }),
        ).rejects.toThrow();
        await expect(mgr!.ops.melt.execute('')).rejects.toThrow();
      });

      it('should reject melt preparation for untrusted mint', async () => {
        await mgr!.mint.untrustMint(mintUrl);
        const invoice = createFakeInvoice(15);
        await expect(
          mgr!.quotes.melt.create({
            mintUrl,
            method: 'bolt11',
            methodData: { invoice },
            unit: testUnit,
          }),
        ).rejects.toThrow();
      });

      it('should reject executing a missing melt operation', async () => {
        await expect(mgr!.ops.melt.execute('missing-operation')).rejects.toThrow();
      });

      it('should execute a melt operation (may skip swap if exact amount)', async () => {
        const invoice = createFakeInvoice(20);
        const getMintBalance = async () =>
          (await mgr!.wallet.balances.byMint({ mintUrls: [mintUrl], units: [testUnit] }))[mintUrl]!;
        const balanceBefore = await getMintBalance();
        const prepared = await prepareMeltOperation(mgr!, mintUrl, invoice, testUnit);

        expect(prepared.quoteId).toBeDefined();
        expect(prepared.amount.toNumber()).toBeGreaterThan(0);

        const balanceAfterPrepare = await getMintBalance();
        expect(balanceAfterPrepare.reserved.toNumber()).toBeGreaterThan(0);
        expect(balanceAfterPrepare.total.toNumber()).toBe(balanceBefore.total.toNumber());

        const result = await mgr!.ops.melt.execute(prepared.id);
        expect(result.id).toBe(prepared.id);
        expect(result.quoteId).toBe(prepared.quoteId);

        const storedOperation = await repositories!.meltOperationRepository.getById(prepared.id);
        expect(storedOperation?.state).toBe(result.state);

        expect(result.state).toBe('finalized');
        if (result.state !== 'finalized') {
          throw new Error(`Expected finalized melt result, got ${result.state}`);
        }

        const balanceAfterExecute = await getMintBalance();
        const expectedTotal = balanceBefore.total
          .subtract(result.amount)
          .subtract(result.swap_fee)
          .subtract(result.effectiveFee!);

        expect(balanceAfterExecute.reserved.toNumber()).toBe(0);
        expect(balanceAfterExecute.total.toNumber()).toBe(expectedTotal.toNumber());
      });

      it('should execute a melt operation by quote params', async () => {
        const invoice = createFakeInvoice(25);
        const prepared = await prepareMeltOperation(mgr!, mintUrl, invoice, testUnit);

        expect(prepared.quoteId).toBeDefined();

        const stored = await repositories!.meltOperationRepository.getByQuoteId(
          mintUrl,
          prepared.quoteId,
        );
        expect(stored).toHaveLength(1);
        expect(stored[0]!.state).toBe('prepared');

        const byQuote = await mgr!.ops.melt.getByQuote({
          mintUrl,
          quoteId: prepared.quoteId,
        });
        expect(byQuote?.id).toBeDefined();

        const executed = await mgr!.ops.melt.execute(byQuote!.id);

        expect(executed).toBeDefined();
        expect(executed?.mintUrl).toBe(mintUrl);
        expect(executed?.quoteId).toBe(prepared.quoteId);

        const operationAfterExecute = await repositories!.meltOperationRepository.getById(
          executed!.id,
        );
        expect(operationAfterExecute).toBeDefined();
        expect(operationAfterExecute!.state).toBe(executed!.state);

        if (executed?.state === 'finalized') {
          const settlement = executed as {
            changeAmount?: Amount;
            effectiveFee?: Amount;
            finalizedData?: { preimage?: string };
          };
          const storedSettlement = operationAfterExecute as {
            changeAmount?: Amount;
            effectiveFee?: Amount;
            finalizedData?: { preimage?: string };
          };
          const meltQuote = await createTestMint(mintUrl).checkMeltQuoteBolt11(prepared.quoteId);
          const expectedPreimage = meltQuote.payment_preimage || undefined;
          expect(settlement.changeAmount).toBeDefined();
          expect(settlement.effectiveFee).toBeDefined();
          expect(settlement.finalizedData?.preimage || undefined).toBe(expectedPreimage);
          expect(operationAfterExecute?.state).toBe('finalized');
          expectAmountEquals(expect, storedSettlement.changeAmount, settlement.changeAmount!);
          expectAmountEquals(expect, storedSettlement.effectiveFee, settlement.effectiveFee!);
          expect(storedSettlement.finalizedData?.preimage || undefined).toBe(expectedPreimage);
        }

        if (executed?.state === 'pending') {
          let refreshed = await mgr!.ops.melt.refresh(executed.id);
          expect(refreshed).toBeDefined();

          const operationAfterCheck = await repositories!.meltOperationRepository.getById(
            executed!.id,
          );
          expect(operationAfterCheck).toBeDefined();

          if (refreshed.state === 'pending') {
            refreshed = await mgr!.ops.melt.refresh(executed.id);
          }

          const operationAfterRetry = await repositories!.meltOperationRepository.getById(
            executed!.id,
          );
          expect(operationAfterRetry).toBeDefined();

          if (refreshed.state === 'finalized') {
            const settlement = refreshed as {
              changeAmount?: Amount;
              effectiveFee?: Amount;
              finalizedData?: { preimage?: string };
            };
            const storedSettlement = operationAfterRetry as {
              changeAmount?: Amount;
              effectiveFee?: Amount;
              finalizedData?: { preimage?: string };
            };
            const meltQuote = await createTestMint(mintUrl).checkMeltQuoteBolt11(refreshed.quoteId);
            const expectedPreimage = meltQuote.payment_preimage || undefined;
            expect(operationAfterRetry!.state).toBe('finalized');
            expect(settlement.changeAmount).toBeDefined();
            expect(settlement.effectiveFee).toBeDefined();
            expect(settlement.finalizedData?.preimage || undefined).toBe(expectedPreimage);
            expectAmountEquals(expect, storedSettlement.changeAmount, settlement.changeAmount!);
            expectAmountEquals(expect, storedSettlement.effectiveFee, settlement.effectiveFee!);
            expect(storedSettlement.finalizedData?.preimage || undefined).toBe(expectedPreimage);
          } else if (refreshed.state === 'rolled_back') {
            expect(operationAfterRetry!.state).toBe('rolled_back');
          } else {
            expect(operationAfterRetry!.state).toBe('pending');
          }
        }
      });

      it('should return null when resolving a missing melt quote', async () => {
        const missingOperation = await mgr!.ops.melt.getByQuote({
          mintUrl,
          quoteId: 'missing-quote',
        });
        expect(missingOperation).toBe(null);
      });
    });

    describe('History', () => {
      let repositoriesDispose: (() => Promise<void>) | undefined;

      beforeEach(async () => {
        const { repositories, dispose } = await createRepositories();
        repositoriesDispose = dispose;
        mgr = await initializeCoco({
          repo: repositories,
          seedGetter,
          logger,
        });

        await mgr.mint.addMint(mintUrl, { trusted: true });

        await mintAmount(mgr!, mintUrl, 100, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
      });

      it('should retrieve paginated history', async () => {
        const history = await mgr!.history.getPaginatedHistory(0, 10);
        expect(Array.isArray(history)).toBe(true);
      });

      it('should create send history entry with state when send operation is executed', async () => {
        const sendAmount = 20;
        const pendingHistoryPromise = waitForSendHistoryState(mgr!, 'pending', {
          amount: sendAmount,
        });
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        const { operation } = await mgr!.ops.send.execute(preparedSend.id);
        await pendingHistoryPromise;

        const history = await mgr!.history.getPaginatedHistory(0, 10);
        const sendEntry = history.find((e) => e.type === 'send' && e.operationId === operation.id)!;

        expect(sendEntry).toBeDefined();
        expect(sendEntry!.type).toBe('send');
        if (sendEntry!.type === 'send') {
          expect(await mgr!.history.getOperationIdForHistoryEntry(sendEntry.id)).toBe(operation.id);
          expect(sendEntry.operationId).toBeDefined();
          expect(sendEntry.state).toBe('pending');
          expectAmountEquals(expect, sendEntry.amount, sendAmount);
          expect(sendEntry.token).toBeDefined();
          expect(sendEntry.token!.proofs.length).toBeGreaterThan(0);
          expect(typeof sendEntry.token!.proofs[0]!.amount.toNumber).toBe('function');
        }
      });

      it('should store operationId for mint history entries', async () => {
        const pendingMint = await prepareMintOperation(mgr!, mintUrl, 21, testUnit);

        const history = await mgr!.history.getPaginatedHistory(0, 20);
        const mintEntry = history.find(
          (entry) => entry.type === 'mint' && entry.quoteId === pendingMint.quoteId,
        );

        expect(mintEntry).toBeDefined();
        if (mintEntry?.type === 'mint') {
          expect(mintEntry.operationId).toBe(pendingMint.id);
          expect(await mgr!.history.getOperationIdForHistoryEntry(mintEntry.id)).toBe(
            pendingMint.id,
          );
        }
      });

      it('should create melt history entry when a melt operation is prepared', async () => {
        const invoice = createFakeInvoice(15);
        const historyPromise = waitForMeltHistoryState(mgr!, 'prepared');
        const prepared = await prepareMeltOperation(mgr!, mintUrl, invoice, testUnit);

        const historyEvent = await historyPromise;
        expect(historyEvent.entry.quoteId).toBe(prepared.quoteId);
        expectAmountEquals(expect, historyEvent.entry.amount, prepared.amount);

        const history = await mgr!.history.getPaginatedHistory(0, 10);
        const meltEntry = history.find(
          (entry) => entry.type === 'melt' && entry.quoteId === prepared.quoteId,
        );

        expect(meltEntry).toBeDefined();
        if (meltEntry?.type === 'melt') {
          expect(meltEntry.operationId).toBe(prepared.id);
          expect(await mgr!.history.getOperationIdForHistoryEntry(meltEntry.id)).toBe(prepared.id);
          expect(meltEntry.state).toBe('prepared');
          expectAmountEquals(expect, meltEntry.amount, prepared.amount);
        }
      });

      it('should store operationId for receive history entries created via ops.receive', async () => {
        const preparedSend = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(18) });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);

        const preparedReceive = await mgr!.ops.receive.prepare({ token });
        const finalizedReceive = await mgr!.ops.receive.execute(preparedReceive.id);

        const history = await mgr!.history.getPaginatedHistory(0, 20);
        const receiveEntry = history.find(
          (entry) => entry.type === 'receive' && entry.operationId === finalizedReceive.id,
        );

        expect(receiveEntry).toBeDefined();
        if (receiveEntry?.type === 'receive') {
          expect(await mgr!.history.getOperationIdForHistoryEntry(receiveEntry.id)).toBe(
            finalizedReceive.id,
          );
          expectAmountEquals(expect, receiveEntry.amount, finalizedReceive.amount);
          expect(receiveEntry.token).toBeDefined();
          expect(receiveEntry.token!.proofs.length).toBeGreaterThan(0);
          expect(typeof receiveEntry.token!.proofs[0]!.amount.toNumber).toBe('function');
        }
      });

      it('should emit history:updated events for send state changes', async () => {
        const historyEvents: any[] = [];
        const unsubscribe = mgr!.on('history:updated', (payload) => {
          if (payload.entry.type === 'send') {
            historyEvents.push(payload);
          }
        });

        const sendAmount = 15;
        const pendingHistoryPromise = waitForSendHistoryState(mgr!, 'pending', {
          amount: sendAmount,
        });
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        await mgr!.ops.send.execute(preparedSend.id);
        await pendingHistoryPromise;

        // Should have at least 2 history events: prepared and pending
        expect(historyEvents.length).toBeGreaterThanOrEqual(2);

        // First event should be prepared state
        const preparedEvent = historyEvents.find(
          (e) => e.entry.type === 'send' && e.entry.state === 'prepared',
        );
        expect(preparedEvent).toBeDefined();

        // Second event should be pending state with token
        const pendingEvent = historyEvents.find(
          (e) => e.entry.type === 'send' && e.entry.state === 'pending',
        );
        expect(pendingEvent).toBeDefined();
        if (pendingEvent && pendingEvent.entry.type === 'send') {
          expect(pendingEvent.entry.token).toBeDefined();
        }

        unsubscribe();
      });
    });

    describe('Send Operations API', () => {
      let repositoriesDispose: (() => Promise<void>) | undefined;

      beforeEach(async () => {
        const { repositories, dispose } = await createRepositories();
        repositoriesDispose = dispose;
        mgr = await initializeCoco({
          repo: repositories,
          seedGetter,
          logger,
          watchers: {
            mintOperationWatcher: {
              disabled: true,
            },
          },
          subscriptions: watcherTestSubscriptions,
        });

        await mgr.mint.addMint(mintUrl, { trusted: true });

        await mintAmount(mgr!, mintUrl, 200, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
      });

      it('should get pending send operations', async () => {
        // Initially no pending operations
        const pendingBefore = await mgr!.ops.send.listInFlight();
        expect(Array.isArray(pendingBefore)).toBe(true);

        // Send tokens to create a pending operation
        const sendAmount = 30;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        await mgr!.ops.send.execute(preparedSend.id);

        const pendingAfter = await mgr!.ops.send.listInFlight();
        expect(pendingAfter.length).toBeGreaterThan(0);

        const operation = pendingAfter[0];
        expect(operation?.state).toBe('pending');
        expect(operation?.mintUrl).toBe(mintUrl);
      });

      it('should get operation by ID', async () => {
        let operationId: string | undefined;

        mgr!.once('send:pending', (payload) => {
          operationId = payload.operationId;
        });

        const sendAmount = 25;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        await mgr!.ops.send.execute(preparedSend.id);

        expect(operationId).toBeDefined();

        const operation = await mgr!.ops.send.get(operationId!);
        expect(operation).toBeDefined();
        expect(operation!.id).toBe(operationId);
        expect(operation!.state).toBe('pending');
      });

      it('should rollback a pending send operation', async () => {
        let operationId: string | undefined;

        mgr!.once('send:pending', (payload) => {
          operationId = payload.operationId;
        });

        const amountBefore = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        const sendAmount = 40;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        await mgr!.ops.send.execute(preparedSend.id);

        const amountAfterSend = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        // Balance should be lower after send
        expect(amountAfterSend).toBeLessThan(amountBefore);

        // Listen for rollback event
        const rolledBackPromise = new Promise((resolve) => {
          mgr!.once('send:rolled-back', (payload) => {
            expect(payload.operationId).toBe(operationId);
            expect(payload.operation.state).toBe('rolled_back');
            resolve(payload);
          });
        });

        // Rollback the operation
        await mgr!.ops.send.reclaim(operationId!);
        await rolledBackPromise;

        // Operation should be rolled back
        const operation = await mgr!.ops.send.get(operationId!);
        expect(operation!.state).toBe('rolled_back');

        // Balance should be restored (minus fees for swap if any)
        const amountAfterRollback = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(amountAfterRollback).toBeGreaterThan(amountAfterSend);
      });

      it('should update history state to rolled_back on rollback', async () => {
        const sendAmount = 35;
        const pendingPromise = waitForEvent<{ operationId: string }>(mgr!, 'send:pending');
        const pendingHistoryPromise = waitForSendHistoryState(mgr!, 'pending', {
          amount: sendAmount,
        });
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        await mgr!.ops.send.execute(preparedSend.id);
        const { operationId } = await pendingPromise;
        await pendingHistoryPromise;

        // Check initial history state
        let history = await mgr!.history.getPaginatedHistory(0, 10);
        let sendEntry = history.find(
          (e) => e.type === 'send' && (e as any).operationId === operationId,
        );
        expect(sendEntry).toBeDefined();
        expect((sendEntry as any).state).toBe('pending');

        // Rollback
        const rolledBackHistoryPromise = waitForSendHistoryState(mgr!, 'rolled_back', {
          operationId,
        });
        await mgr!.ops.send.reclaim(operationId!);
        await rolledBackHistoryPromise;

        // Check updated history state
        history = await mgr!.history.getPaginatedHistory(0, 10);
        sendEntry = history.find(
          (e) => e.type === 'send' && (e as any).operationId === operationId,
        );
        expect(sendEntry).toBeDefined();
        expect((sendEntry as any).state).toBe('rolled_back');
      });

      it('should finalize a pending send operation when proofs are spent', async () => {
        const pendingPromise = waitForEvent<{ operationId: string }>(mgr!, 'send:pending');

        const sendAmount = 20;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
        });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);

        const { operationId } = await pendingPromise;
        const finalizedPromise = waitForEvent<{ operationId: string }>(
          mgr!,
          'send:finalized',
          (payload) => payload.operationId === operationId,
        );
        const finalizedHistoryPromise = waitForSendHistoryState(mgr!, 'finalized', { operationId });

        // Receive the token (simulates recipient claiming)
        await mgr!.wallet.receive(token);

        // Wait for proof state watcher to detect spent proofs and finalize
        await finalizedPromise;
        await finalizedHistoryPromise;

        // Operation should be finalized
        const operation = await mgr!.ops.send.get(operationId);
        expect(operation!.state).toBe('finalized');

        // Check history state
        const history = await mgr!.history.getPaginatedHistory(0, 10);
        const sendEntry = history.find(
          (e) => e.type === 'send' && (e as any).operationId === operationId,
        );
        expect(sendEntry).toBeDefined();
        expect((sendEntry as any).state).toBe('finalized');
      }, 10000);

      it('should recover pending operations on startup', async () => {
        // Create a pending operation
        let operationId: string | undefined;
        mgr!.once('send:pending', (payload) => {
          operationId = payload.operationId;
        });

        const preparedSend = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(25) });
        await mgr!.ops.send.execute(preparedSend.id);

        // Verify operation is pending
        const operationBefore = await mgr!.ops.send.get(operationId!);
        expect(operationBefore!.state).toBe('pending');

        // Manually call recovery (simulates restart)
        await mgr!.ops.send.recovery.run();

        // Operation should still exist (recovery handles it)
        const operationAfter = await mgr!.ops.send.get(operationId!);
        expect(operationAfter).toBeDefined();
      });
    });

    describe('Send Reclaim After Claim', () => {
      let repositoriesDispose: (() => Promise<void>) | undefined;

      beforeEach(async () => {
        const { repositories, dispose } = await createRepositories();
        repositoriesDispose = dispose;
        // No proof-state watcher: the wallet must learn about the claim from its own reclaim.
        mgr = await initializeCoco({
          repo: repositories,
          seedGetter,
          logger,
          watchers: {
            mintOperationWatcher: { disabled: true },
            proofStateWatcher: { disabled: true },
          },
        });
        await mgr.mint.addMint(mintUrl, { trusted: true });
        await mintAmount(mgr!, mintUrl, 200, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
      });

      it('should finalize the send and reject when reclaiming a token the recipient claimed', async () => {
        const prepared = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(40) });
        const { operation, token } = await mgr!.ops.send.execute(prepared.id);
        const balanceAfterSend = await getMintTotalBalance(mgr!, mintUrl, testUnit);

        const recipient = new Wallet(createTestMint(mintUrl), { unit: testUnit });
        await recipient.loadMint();
        await recipient.receive(token);
        expect((await mgr!.ops.send.get(operation.id))?.state).toBe('pending');

        const finalized = waitForEvent<{ operationId: string }>(
          mgr!,
          'send:finalized',
          (payload) => payload.operationId === operation.id,
        );
        const finalizedHistory = waitForSendHistoryState(mgr!, 'finalized', {
          operationId: operation.id,
        });
        await expect(mgr!.ops.send.reclaim(operation.id)).rejects.toThrow();
        await finalized;
        await finalizedHistory;

        expect((await mgr!.ops.send.get(operation.id))?.state).toBe('finalized');
        expect((await mgr!.ops.send.listInFlight()).length).toBe(0);
        expect(await getMintTotalBalance(mgr!, mintUrl, testUnit)).toBe(balanceAfterSend);
        expect(await getMintSpendableBalance(mgr!, mintUrl, testUnit)).toBe(balanceAfterSend);
      }, 30000);
    });

    describe('Send Operation Locking', () => {
      let repositoriesDispose: (() => Promise<void>) | undefined;

      beforeEach(async () => {
        const { repositories, dispose } = await createRepositories();
        repositoriesDispose = dispose;
        mgr = await initializeCoco({
          repo: repositories,
          seedGetter,
          logger,
          watchers: {
            mintOperationWatcher: {
              disabled: true,
            },
            proofStateWatcher: {
              disabled: true,
            },
          },
        });

        await mgr.mint.addMint(mintUrl, { trusted: true });

        await mintAmount(mgr!, mintUrl, 300, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
      });

      it('should prevent concurrent execution of executePreparedSend on same operation', async () => {
        // Prepare a send operation
        const prepared = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(30) });
        expect(prepared.state).toBe('prepared');

        // Execute once - should work
        const { operation } = await mgr!.ops.send.execute(prepared.id);
        expect(operation.state).toBe('pending');

        // Second execute should fail because operation state is no longer 'prepared'
        await expect(mgr!.ops.send.execute(prepared.id)).rejects.toThrow();
      });

      it('should prevent concurrent rollback on same operation', async () => {
        // Send and capture operation ID
        let operationId: string | undefined;
        mgr!.once('send:pending', (payload) => {
          operationId = payload.operationId;
        });

        const preparedSend = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(40) });
        await mgr!.ops.send.execute(preparedSend.id);
        expect(operationId).toBeDefined();

        // Start two rollbacks concurrently - second should fail
        const rollback1 = mgr!.ops.send.reclaim(operationId!);
        const rollback2 = mgr!.ops.send.reclaim(operationId!);

        // Wait for both to settle
        const results = await Promise.allSettled([rollback1, rollback2]);

        // One should succeed, one should fail
        const succeeded = results.filter((r) => r.status === 'fulfilled');
        const failed = results.filter((r) => r.status === 'rejected');

        expect(succeeded.length).toBe(1);
        expect(failed.length).toBe(1);

        // Verify it was an "already in progress" error
        const error = failed[0] as PromiseRejectedResult;
        expect(error.reason.message).toContain('already in progress');
      });

      it('should prevent concurrent finalize on same operation', async () => {
        // Send and capture operation ID
        let operationId: string | undefined;
        mgr!.once('send:pending', (payload) => {
          operationId = payload.operationId;
        });

        const preparedSend = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(35) });
        const { token } = await mgr!.ops.send.execute(preparedSend.id);
        expect(operationId).toBeDefined();

        // Receive the token to make proofs spent (so finalize can work)
        await mgr!.wallet.receive(token);

        // Start two finalizes concurrently - at most one should execute the main logic
        const finalize1 = mgr!.ops.send.finalize(operationId!);
        const finalize2 = mgr!.ops.send.finalize(operationId!);

        // Wait for both to settle
        const results = await Promise.allSettled([finalize1, finalize2]);

        // Due to idempotent pre-checks, both might succeed if first completes before second checks
        // But if they're truly concurrent, second should fail with "already in progress"
        // Either way, operation should be completed
        const operation = await mgr!.ops.send.get(operationId!);
        expect(operation!.state).toBe('finalized');
      });

      it('should prevent concurrent recoverPendingOperations calls', async () => {
        // Start two recovery processes concurrently
        const recovery1 = mgr!.ops.send.recovery.run();
        const recovery2 = mgr!.ops.send.recovery.run();

        // Wait for both to settle
        const results = await Promise.allSettled([recovery1, recovery2]);

        // One should succeed, one should fail
        const succeeded = results.filter((r) => r.status === 'fulfilled');
        const failed = results.filter((r) => r.status === 'rejected');

        expect(succeeded.length).toBe(1);
        expect(failed.length).toBe(1);

        // Verify it was an "already in progress" error
        const error = failed[0] as PromiseRejectedResult;
        expect(error.reason.message).toContain('already in progress');
      });

      it('should report unlocked state before and after executePreparedSend', async () => {
        // Prepare a send operation
        const prepared = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(25) });

        // Before execution starts, operation should not be locked
        expect(mgr!.ops.send.diagnostics.isLocked(prepared.id)).toBe(false);

        await mgr!.ops.send.execute(prepared.id);

        // After execute completes, operation should no longer be locked
        expect(mgr!.ops.send.diagnostics.isLocked(prepared.id)).toBe(false);
      });

      it('should report correct recovery status via isRecoveryInProgress', async () => {
        // Before recovery starts, should not be in progress
        expect(mgr!.ops.send.recovery.inProgress()).toBe(false);

        // Start recovery
        const recoveryPromise = mgr!.ops.send.recovery.run();
        expect(mgr!.ops.send.recovery.inProgress()).toBe(true);

        // After recovery completes, should no longer be in progress
        await recoveryPromise;
        expect(mgr!.ops.send.recovery.inProgress()).toBe(false);
      });

      it('should allow sequential operations on same operation ID after first completes', async () => {
        // Prepare and execute
        const prepared = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(20) });
        const { operation } = await mgr!.ops.send.execute(prepared.id);

        // Rollback should work (operation is now unlocked)
        await mgr!.ops.send.reclaim(operation.id);

        // Verify rolled back
        const finalOp = await mgr!.ops.send.get(operation.id);
        expect(finalOp!.state).toBe('rolled_back');
      });

      it('should not affect different operations when one is locked', async () => {
        // Prepare two operations
        const prepared1 = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(15) });
        const prepared2 = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(15) });

        // Execute both - they have different IDs so both should work
        const [result1, result2] = await Promise.all([
          mgr!.ops.send.execute(prepared1.id),
          mgr!.ops.send.execute(prepared2.id),
        ]);

        expect(result1.operation.state).toBe('pending');
        expect(result2.operation.state).toBe('pending');
      });
    });

    describe('Event System', () => {
      it('should emit counter:updated events', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          const counterEvents: unknown[] = [];
          const unsubscribe = mgr.on('counter:updated', (payload) => {
            counterEvents.push(payload);
          });

          await mintAmount(mgr!, mintUrl, 100, testUnit);

          expect(counterEvents.length).toBeGreaterThan(0);
          unsubscribe();
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should emit proofs:saved events', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          const proofsEvents: unknown[] = [];
          const unsubscribe = mgr.on('proofs:saved', (payload) => {
            proofsEvents.push(payload);
          });

          await mintAmount(mgr!, mintUrl, 100, testUnit);

          expect(proofsEvents.length).toBeGreaterThan(0);
          unsubscribe();
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should emit proofs:state-changed events on send', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          await mintAmount(mgr!, mintUrl, 200, testUnit);

          const stateChanges: unknown[] = [];
          const savedProofs: unknown[] = [];
          const unsubStateChange = mgr.on('proofs:state-changed', (payload) => {
            stateChanges.push(payload);
          });
          const unsubSaved = mgr.on('proofs:saved', (payload) => {
            savedProofs.push(payload);
          });

          const preparedSend = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(50) });
          await mgr!.ops.send.execute(preparedSend.id);

          expect(stateChanges.length).toBeGreaterThan(0);
          const spentChange = stateChanges.find(
            (p: any) => p.mintUrl === mintUrl && p.state === 'spent',
          );
          expect(spentChange).toBeDefined();

          // Inflight proofs can come from either:
          // 1. proofs:state-changed with state='inflight' (exact match case)
          // 2. proofs:saved with inflight proofs (swap case)
          const inflightStateChange = stateChanges.find(
            (p: any) => p.mintUrl === mintUrl && p.state === 'inflight',
          );
          const inflightSaved = savedProofs.find(
            (p: any) =>
              p.mintUrl === mintUrl && p.proofs?.some((proof: any) => proof.state === 'inflight'),
          );
          expect(inflightStateChange || inflightSaved).toBeDefined();

          unsubStateChange();
          unsubSaved();
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });
    });

    describe('Watchers and Processors', () => {
      it('should automatically process paid mint quotes with watcher enabled', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            watchers: {
              mintOperationWatcher: {
                watchExistingPendingOnStart: false,
              },
            },
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBe(0);

          const finalizedPromise = waitForEvent<{
            mintUrl: string;
            operationId: string;
            operation: { amount: Amount };
          }>(mgr!, 'mint-op:finalized');
          const pendingMint = await prepareMintOperation(mgr!, mintUrl, 150, testUnit);
          const finalized = await finalizedPromise;
          expect(finalized.mintUrl).toBe(mintUrl);
          expect(finalized.operationId).toBe(pendingMint.id);
          expectAmountEquals(expect, finalized.operation.amount, 150);

          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBeGreaterThanOrEqual(150);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('repairs subscriptions and continues automatic minting', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          await mgr.ensureSubscriptions();

          await mintAmount(mgr!, mintUrl, 100, testUnit);

          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBeGreaterThanOrEqual(100);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should bootstrap inflight proof watchers on restart when enabled', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            watchers: {
              mintOperationWatcher: { disabled: true },
              proofStateWatcher: { disabled: true },
            },
            subscriptions: watcherTestSubscriptions,
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });

          await mintAmount(mgr!, mintUrl, 200, testUnit);

          let operationId: string | undefined;
          const pendingPromise = new Promise((resolve) => {
            mgr!.once('send:pending', (payload) => {
              operationId = payload.operationId;
              resolve(payload);
            });
          });

          const preparedSend = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(20) });
          const { token } = await mgr!.ops.send.execute(preparedSend.id);
          await pendingPromise;

          const pendingOperation = await mgr!.ops.send.get(operationId!);
          expect(pendingOperation!.state).toBe('pending');

          await mgr.dispose();
          mgr = undefined;

          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
            watchers: {
              mintOperationWatcher: { disabled: true },
              proofStateWatcher: { watchExistingInflightOnStart: true },
            },
            subscriptions: watcherTestSubscriptions,
          });

          await mgr.mint.addMint(mintUrl, { trusted: true });
          const finalizedPromise = waitForEvent<{ operationId: string }>(
            mgr!,
            'send:finalized',
            (payload) => payload.operationId === operationId,
          );
          await mgr!.wallet.receive(token);
          await finalizedPromise;

          const finalized = await mgr!.ops.send.get(operationId!);
          expect(finalized!.state).toBe('finalized');
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      }, 20000);
    });

    describe('Background progression', () => {
      // Live work starts after initialization with fixed owner selection. Startup cases reopen
      // a Session explicitly and retain its normal Operation Recovery.
      const ownersDisabled = {
        watchers: {
          mintOperationWatcher: { disabled: true },
          meltQuoteWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
          meltSettlementProcessor: { disabled: true },
        },
      };

      async function startSession(
        repo: Repositories,
        selection: Pick<CocoConfig, 'watchers' | 'processors' | 'webSocketFactory'> = {},
      ) {
        const manager = await initializeCoco({
          repo,
          seedGetter,
          logger,
          subscriptions: watcherTestSubscriptions,
          ...ownersDisabled,
          watchers: { ...ownersDisabled.watchers, ...selection.watchers },
          processors: { ...ownersDisabled.processors, ...selection.processors },
          webSocketFactory: selection.webSocketFactory,
        });
        await manager.mint.addMint(mintUrl, { trusted: true });
        return manager;
      }

      async function stopSession() {
        await mgr?.dispose();
        mgr = undefined;
      }

      async function withSession(
        run: (manager: Manager, repo: Repositories) => Promise<void>,
        selection: Pick<CocoConfig, 'watchers' | 'processors'> = {},
      ) {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await startSession(repositories, selection);
          await run(mgr, repositories);
        } finally {
          await stopSession();
          await dispose();
        }
      }

      async function refreshUntilReady(manager: Manager, quoteId: string) {
        for (let attempt = 0; attempt < 80; attempt++) {
          const quote = await manager.quotes.mint.refresh({ mintUrl, quoteId });
          if (isMintQuoteReady(quote)) return quote;
          await new Promise((resolve) => setTimeout(resolve, MINT_QUOTE_READY_REFRESH_INTERVAL_MS));
        }
        throw new Error(`Mint quote ${quoteId} did not become ready`);
      }

      async function refreshUntilSettled(manager: Manager, operationId: string) {
        for (let attempt = 0; attempt < 80; attempt++) {
          const operation = await manager.ops.mint.refresh(operationId);
          if (operation.state !== 'pending') return operation;
          await new Promise((resolve) => setTimeout(resolve, MINT_QUOTE_READY_REFRESH_INTERVAL_MS));
        }
        throw new Error(`Mint operation ${operationId} stayed pending`);
      }

      async function fundedPendingSend(manager: Manager, target?: { pubkey: string }) {
        await mintAmount(manager, mintUrl, 100, testUnit);
        const prepared = await manager.ops.send.prepare({
          mintUrl,
          amount: testAmount(20),
          ...(target ? { target: { type: 'p2pk' as const, pubkey: target.pubkey } } : {}),
        });
        return manager.ops.send.execute(prepared.id);
      }

      for (const method of ['bolt11', 'bolt12', 'onchain'] as const) {
        it(`executes a fresh ${method} claim without preparation when advertised`, async () => {
          await withSession(
            async (manager) => {
              if (!(await mintSupportsMethodUnit(manager, mintUrl, 4, method, testUnit))) return;
              const quote = await manager.quotes.mint.create(
                method === 'onchain'
                  ? { mintUrl, method, unit: testUnit }
                  : { mintUrl, method, amount: testAmount(12) },
              );
              if (method === 'bolt11') await refreshUntilReady(manager, quote.quoteId);
              else
                await waitForReusableQuoteAvailable(
                  manager,
                  mintUrl,
                  quote.quoteId,
                  testAmount(12),
                  method,
                );
              expect(await manager.ops.mint.listByQuote(quote)).toHaveLength(0);

              const operation = await manager.ops.mint.execute(
                method === 'bolt11' ? { quote } : { quote, amount: 7 },
              );
              const claimed = method === 'bolt11' ? 12 : 7;
              expect(operation.state).toBe('finalized');
              expect(operation.unit).toBe(testUnit);
              expectAmountEquals(expect, operation.amount, claimed);
              expect((await manager.ops.mint.refresh(operation.id)).state).toBe('finalized');
              expect(await getMintTotalBalance(manager, mintUrl, testUnit)).toBe(claimed);
              const history = await manager.history.getPaginatedHistory();
              expect(history).toHaveLength(1);
              const entry = history[0];
              if (entry?.type !== 'mint') throw new Error('Expected Mint history entry');
              expect(entry.operationId).toBe(operation.id);
              expect(entry.state).toBe('finalized');
              expect(entry.unit).toBe(testUnit);
              expectAmountEquals(expect, entry.amount, claimed);
            },
            { processors: { mintSwapOperationProcessor: { disabled: true } } },
          );
        }, 30000);
      }

      it('claims a cached paid quote without an operation on processor startup', async () => {
        await withSession(async (manager, repo) => {
          const quote = await manager.quotes.mint.create({
            mintUrl,
            amount: 40,
            unit: testUnit,
            method: 'bolt11',
          });
          await refreshUntilReady(manager, quote.quoteId);

          await manager.dispose();
          manager = mgr = await startSession(repo, { processors: { mintOperationProcessor: {} } });
          await manager.waitForMintOperationProcessor();

          const operations = await manager.ops.mint.listByQuote({
            mintUrl,
            quoteId: quote.quoteId,
          });
          expect(operations[0]?.state).toBe('finalized');
          expect(await getMintTotalBalance(manager, mintUrl, testUnit)).toBe(40);
        });
      }, 30000);

      it('advances a pending Mint from an explicit quote refresh with its watcher disabled', async () => {
        await withSession(
          async (manager) => {
            const operation = await prepareMintOperation(manager, mintUrl, 40, testUnit);

            await manager.waitForMintOperationProcessor();
            expect((await manager.ops.mint.get(operation.id))?.state).toBe('pending');

            await refreshUntilReady(manager, operation.quoteId);
            await manager.waitForMintOperationProcessor();

            expect((await manager.ops.mint.get(operation.id))?.state).toBe('finalized');
          },
          { processors: { mintOperationProcessor: {} } },
        );
      }, 30000);

      it('records Mint watcher observations without advancing while its processor is disabled', async () => {
        await withSession(
          async (manager) => {
            // FakeWallet can pay the quote before operation preparation returns.
            const observed = waitForEvent<{ quote: MintQuote }>(
              manager,
              'mint-quote:updated',
              ({ quote }) => isMintQuoteReady(quote),
            );

            const operation = await prepareMintOperation(manager, mintUrl, 40, testUnit);
            const { quote } = await observed;
            expect(quote.mintUrl).toBe(operation.mintUrl);
            expect(quote.quoteId).toBe(operation.quoteId);
            await manager.dispose();

            expect((await manager.ops.mint.get(operation.id))?.state).toBe('pending');
            expect(await getMintTotalBalance(manager, mintUrl, testUnit)).toBe(0);
          },
          { watchers: { mintOperationWatcher: {} } },
        );
      }, 30000);

      it('suppresses automatic Mint claims while allowing explicit execution', async () => {
        await withSession(
          async (manager) => {
            const operation = await prepareMintOperation(manager, mintUrl, 40, testUnit);
            await refreshUntilReady(manager, operation.quoteId);

            await manager.quotes.mint.refresh({ mintUrl, quoteId: operation.quoteId });
            await manager.waitForMintOperationProcessor();
            expect((await manager.ops.mint.get(operation.id))?.state).toBe('pending');

            expect((await manager.ops.mint.execute(operation.id)).state).toBe('finalized');
          },
          { processors: { mintOperationProcessor: { autoClaimMintQuotes: false } } },
        );
      }, 30000);

      it('completes a paid pending Mint through explicit refresh with its processor disabled', async () => {
        await withSession(async (manager) => {
          const operation = await prepareMintOperation(manager, mintUrl, 40, testUnit);

          const refreshed = await refreshUntilSettled(manager, operation.id);

          expect(refreshed.state).toBe('finalized');
          expect(await getMintTotalBalance(manager, mintUrl, testUnit)).toBe(40);
        });
      }, 30000);

      it('completes a pending Send with locally spent proofs during Session startup', async () => {
        await withSession(async (manager, repo) => {
          const { operation, token } = await fundedPendingSend(manager);
          // The local proof update committed before an interruption left the Send pending.
          await repo.proofRepository.setProofState(
            mintUrl,
            token.proofs.map((proof) => proof.secret),
            'spent',
          );
          await manager.dispose();
          manager = mgr = await startSession(repo, { watchers: { proofStateWatcher: {} } });

          expect((await manager.ops.send.get(operation.id))?.state).toBe('finalized');
        });
      }, 30000);

      it('observes newly pending Sends with its startup scan disabled', async () => {
        await withSession(
          async (manager) => {
            const { operation, token } = await fundedPendingSend(manager);
            const finalized = waitForEvent<{ operationId: string }>(
              manager,
              'send:finalized',
              (payload) => payload.operationId === operation.id,
            );

            const recipient = new Wallet(createTestMint(mintUrl), { unit: testUnit });
            await recipient.loadMint();
            await recipient.receive(token);
            await finalized;

            expect((await manager.ops.send.get(operation.id))?.state).toBe('finalized');
          },
          { watchers: { proofStateWatcher: { watchExistingInflightOnStart: false } } },
        );
      }, 30000);

      describe('legacy tokenless P2PK Sends', () => {
        // Older releases persisted these Sends with neither a token nor their output proof rows.
        async function persistLegacySend(manager: Manager, repo: Repositories) {
          const secretKey = crypto.getRandomValues(new Uint8Array(32));
          const { publicKeyHex } = await manager.keyring.addKeyPair(secretKey);
          const { operation, token } = await fundedPendingSend(manager, { pubkey: publicKeyHex });
          expect(operation.needsSwap).toBe(true);
          const { token: _token, ...legacy } = operation;
          await repo.sendOperationRepository.update({ ...legacy, revision: 0 });
          await repo.proofRepository.deleteProofs(
            mintUrl,
            token.proofs.map((proof) => proof.secret),
          );
          const redeem = async () => {
            const recipient = new Wallet(createTestMint(mintUrl), { unit: testUnit });
            await recipient.loadMint();
            await recipient.receive(token, {
              privkey: Array.from(secretKey, (byte) => byte.toString(16).padStart(2, '0')).join(''),
            });
          };
          return { operation, token, redeem };
        }

        async function expectCompleted(
          manager: Manager,
          repo: Repositories,
          operationId: string,
          token: Token,
          spendable: number,
        ) {
          expect((await manager.ops.send.get(operationId))?.state).toBe('finalized');
          // Completion does not fabricate the output proof rows that were never retained.
          const rows = await repo.proofRepository.getProofsBySecrets(
            mintUrl,
            token.proofs.map((proof) => proof.secret),
          );
          expect(rows).toHaveLength(0);
          expect(await getMintSpendableBalance(manager, mintUrl, testUnit)).toBe(spendable);
        }

        it('completes one already redeemed before the Session starts', async () => {
          await withSession(async (manager, repo) => {
            const { operation, token, redeem } = await persistLegacySend(manager, repo);
            const spendable = await getMintSpendableBalance(manager, mintUrl, testUnit);

            await stopSession();
            await redeem();
            mgr = await startSession(repo, { watchers: { proofStateWatcher: {} } });
            await expectCompleted(mgr, repo, operation.id, token, spendable);
          });
        }, 30000);

        it('stays pending while unspent, then completes from a SPENT notification', async () => {
          await withSession(async (manager, repo) => {
            const { operation, token, redeem } = await persistLegacySend(manager, repo);
            const spendable = await getMintSpendableBalance(manager, mintUrl, testUnit);

            await stopSession();
            let acquired!: () => void;
            const subscribed = new Promise<void>((resolve) => {
              acquired = resolve;
            });
            const restarted = await startSession(repo, {
              watchers: { proofStateWatcher: {} },
              webSocketFactory: (url) => {
                const socket = new WebSocket(url);
                return {
                  close: socket.close.bind(socket),
                  addEventListener: socket.addEventListener.bind(socket),
                  removeEventListener: socket.removeEventListener.bind(socket),
                  send(data) {
                    socket.send(data);
                    const message = JSON.parse(data);
                    if (message.method === 'subscribe' && message.params.kind === 'proof_state')
                      acquired();
                  },
                };
              },
            });
            mgr = restarted;
            const finalized = waitForEvent<{ operationId: string }>(
              restarted,
              'send:finalized',
              (payload) => payload.operationId === operation.id,
            );

            await subscribed;
            expect((await restarted.ops.send.get(operation.id))?.state).toBe('pending');

            await redeem();
            await finalized;

            await expectCompleted(restarted, repo, operation.id, token, spendable);
          });
        }, 30000);
      });
    });

    describe('Full Workflow Integration', () => {
      it('should perform complete end-to-end workflow', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBe(0);

          await mgr.mint.addMint(mintUrl, { trusted: true });

          const pendingMint = await mintAmount(mgr!, mintUrl, 500, testUnit);
          expectAmountEquals(expect, pendingMint.amount, 500);

          const balanceAfterMint = await getMintTotalBalance(mgr, mintUrl, testUnit);
          expect(balanceAfterMint).toBeGreaterThanOrEqual(500);

          const sendAmount = 100;
          const preparedSend1 = await mgr!.ops.send.prepare({
            mintUrl,
            amount: testAmount(sendAmount),
          });
          const { token: token1 } = await mgr!.ops.send.execute(preparedSend1.id);
          expect(token1.proofs.length).toBeGreaterThan(0);

          const amountAfterSend = await getMintSpendableBalance(mgr, mintUrl, testUnit);
          expect(amountAfterSend).toBeLessThan(balanceAfterMint);

          await mgr.wallet.receive(token1);

          const amountAfterReceive = await getMintSpendableBalance(mgr, mintUrl, testUnit);
          expect(amountAfterReceive).toBeGreaterThan(amountAfterSend);

          const preparedSend2 = await mgr!.ops.send.prepare({ mintUrl, amount: testAmount(50) });
          const { token: token2 } = await mgr!.ops.send.execute(preparedSend2.id);
          await mgr.wallet.receive(token2);

          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBeGreaterThanOrEqual(400);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });
    });

    describe('KeyRing Management', () => {
      it('should generate keypair and return secret key when dumpSecretKey is true', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const keypair = await mgr.keyring.generateKeyPair(true);

          expect(keypair.publicKeyHex).toBeDefined();
          expect(keypair.publicKeyHex.length).toBe(66); // 33 bytes in hex
          expect(keypair.secretKey).toBeDefined();
          expect(keypair.secretKey.length).toBe(32);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should retrieve a keypair by public key', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const generated = await mgr.keyring.generateKeyPair(true);
          const retrieved = await mgr.keyring.getKeyPair(generated.publicKeyHex);

          expect(retrieved).toBeDefined();
          expect(retrieved?.publicKeyHex).toBe(generated.publicKeyHex);
          expect(retrieved?.secretKey).toBeDefined();
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should return null for non-existent keypair', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const fakePublicKey = '02' + '00'.repeat(32);
          const retrieved = await mgr.keyring.getKeyPair(fakePublicKey);

          expect(retrieved).toBe(null);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should get latest keypair', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const kp1 = await mgr.keyring.generateKeyPair();
          const kp2 = await mgr.keyring.generateKeyPair();
          const kp3 = await mgr.keyring.generateKeyPair();

          const latest = await mgr.keyring.getLatestKeyPair();

          expect(latest).toBeDefined();
          expect(latest?.publicKeyHex).toBe(kp3.publicKeyHex);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should return null for latest keypair when none exist', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const latest = await mgr.keyring.getLatestKeyPair();

          expect(latest).toBe(null);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should get all keypairs', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const kp1 = await mgr.keyring.generateKeyPair();
          const kp2 = await mgr.keyring.generateKeyPair();
          const secretKey = crypto.getRandomValues(new Uint8Array(32));
          const kp3 = await mgr.keyring.addKeyPair(secretKey);

          const allKeypairs = await mgr.keyring.getAllKeyPairs();

          expect(allKeypairs.length).toBe(3);
          const publicKeys = allKeypairs.map((kp) => kp.publicKeyHex);
          expect(publicKeys).toContain(kp1.publicKeyHex);
          expect(publicKeys).toContain(kp2.publicKeyHex);
          expect(publicKeys).toContain(kp3.publicKeyHex);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should remove a keypair', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          const kp1 = await mgr.keyring.generateKeyPair();
          const kp2 = await mgr.keyring.generateKeyPair();

          // Verify both exist
          let allKeypairs = await mgr.keyring.getAllKeyPairs();
          expect(allKeypairs.length).toBe(2);

          // Remove one
          await mgr.keyring.removeKeyPair(kp1.publicKeyHex);

          // Verify only one remains
          allKeypairs = await mgr.keyring.getAllKeyPairs();
          expect(allKeypairs.length).toBe(1);
          expect(allKeypairs[0]?.publicKeyHex).toBe(kp2.publicKeyHex);

          // Verify removed keypair returns null
          const removed = await mgr.keyring.getKeyPair(kp1.publicKeyHex);
          expect(removed).toBe(null);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should generate deterministic keypairs from same seed', async () => {
        const { repositories: repo1, dispose: dispose1 } = await createRepositories();
        const { repositories: repo2, dispose: dispose2 } = await createRepositories();

        // Use same seed for both managers
        const sharedSeed = crypto.getRandomValues(new Uint8Array(64));
        const sharedSeedGetter = async () => sharedSeed;

        try {
          // First manager generates keypairs
          const mgr1 = await initializeCoco({
            repo: repo1,
            seedGetter: sharedSeedGetter,
            logger,
          });

          const kp1_1 = await mgr1.keyring.generateKeyPair(true);
          const kp1_2 = await mgr1.keyring.generateKeyPair(true);

          await mgr1.dispose();

          // Second manager with same seed generates keypairs
          const mgr2 = await initializeCoco({
            repo: repo2,
            seedGetter: sharedSeedGetter,
            logger,
          });

          const kp2_1 = await mgr2.keyring.generateKeyPair(true);
          const kp2_2 = await mgr2.keyring.generateKeyPair(true);

          await mgr2.dispose();

          // Keypairs should be identical (deterministic derivation)
          expect(kp1_1.publicKeyHex).toBe(kp2_1.publicKeyHex);
          expect(kp1_2.publicKeyHex).toBe(kp2_2.publicKeyHex);
        } finally {
          await dispose1();
          await dispose2();
        }
      });

      it('should preserve derivation index when adding a keypair that was previously generated', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          // Generate a keypair with dumpSecretKey to get the secret key
          const generated = await mgr.keyring.generateKeyPair(true);
          expect(generated.publicKeyHex).toBeDefined();
          expect(generated.secretKey).toBeDefined();

          // Retrieve and verify it has a derivation index
          const retrievedBefore = await mgr.keyring.getKeyPair(generated.publicKeyHex);
          expect(retrievedBefore).toBeDefined();
          expect(retrievedBefore?.derivationIndex).toBeDefined();
          const originalDerivationIndex = retrievedBefore!.derivationIndex;

          // Now add the same keypair via addKeyPair (which doesn't pass derivation index)
          await mgr.keyring.addKeyPair(generated.secretKey);

          // Retrieve again and verify derivation index is preserved
          const retrievedAfter = await mgr.keyring.getKeyPair(generated.publicKeyHex);
          expect(retrievedAfter).toBeDefined();
          expect(retrievedAfter?.derivationIndex).toBe(originalDerivationIndex);
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });

      it('should set derivation index when generating a keypair that was previously added', async () => {
        const { repositories: repo1, dispose: dispose1 } = await createRepositories();
        const { repositories: repo2, dispose: dispose2 } = await createRepositories();

        // Use same seed for both managers
        const sharedSeed = crypto.getRandomValues(new Uint8Array(64));
        const sharedSeedGetter = async () => sharedSeed;

        try {
          // First manager: generate a keypair to discover what the first derived key will be
          const mgr1 = await initializeCoco({
            repo: repo1,
            seedGetter: sharedSeedGetter,
            logger,
          });

          const derivedKp = await mgr1.keyring.generateKeyPair(true);
          expect(derivedKp.secretKey).toBeDefined();

          await mgr1.dispose();

          // Second manager: add the key first (without derivation index), then generate
          const mgr2 = await initializeCoco({
            repo: repo2,
            seedGetter: sharedSeedGetter,
            logger,
          });

          // Add the keypair first (no derivation index)
          const addedKp = await mgr2.keyring.addKeyPair(derivedKp.secretKey);
          expect(addedKp.publicKeyHex).toBe(derivedKp.publicKeyHex);

          // Verify it has no derivation index initially
          const retrievedBefore = await mgr2.keyring.getKeyPair(addedKp.publicKeyHex);
          expect(retrievedBefore).toBeDefined();
          expect(retrievedBefore?.derivationIndex).toBe(undefined);

          // Now generate - this will derive the same key and should set the derivation index
          const generatedKp = await mgr2.keyring.generateKeyPair();
          expect(generatedKp.publicKeyHex).toBe(derivedKp.publicKeyHex);

          // Verify derivation index is now set
          const retrievedAfter = await mgr2.keyring.getKeyPair(addedKp.publicKeyHex);
          expect(retrievedAfter).toBeDefined();
          expect(retrievedAfter?.derivationIndex).toBeDefined();

          await mgr2.dispose();
        } finally {
          await dispose1();
          await dispose2();
        }
      });
    });

    describe('P2PK (Pay-to-Public-Key)', () => {
      let repositoriesDispose: (() => Promise<void>) | undefined;
      let repositories: Repositories | undefined;

      beforeEach(async () => {
        const created = await createRepositories();
        repositories = created.repositories;
        repositoriesDispose = created.dispose;
        mgr = await initializeCoco({
          repo: created.repositories,
          seedGetter,
          logger,
        });

        await mgr.mint.addMint(mintUrl, { trusted: true });

        // Fund the wallet
        await mintAmount(mgr!, mintUrl, 200, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
        repositories = undefined;
      });
      it('should receive token with P2PK locked proofs using added keypair', async () => {
        // Generate a keypair using the KeyRing API
        const secretKey = crypto.getRandomValues(new Uint8Array(32));
        const keypair = await mgr!.keyring.addKeyPair(secretKey);
        expect(keypair.publicKeyHex).toBeDefined();

        // Create a sender wallet with cashu-ts
        const senderWallet = new Wallet(createTestMint(mintUrl), { unit: testUnit });
        await senderWallet.loadMint();

        // Fund the sender wallet
        const senderQuote = await senderWallet.createMintQuote<MintQuoteBolt11Response>('bolt11', {
          amount: 100,
        });
        let quoteState = await senderWallet.checkMintQuoteBolt11(senderQuote.quote);
        let attempts = 0;
        while (quoteState.state !== 'PAID' && attempts <= 3) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          quoteState = await senderWallet.checkMintQuoteBolt11(senderQuote.quote);
          attempts++;
        }
        const senderProofs = await senderWallet.mintProofsBolt11(100, senderQuote.quote);
        expect(senderProofs.length).toBeGreaterThan(0);

        // Create P2PK locked token using cashu-ts send method with pubkey
        const sendAmount = 50;
        const { send: p2pkProofs } = await senderWallet.ops
          .send(sendAmount, senderProofs)
          .asLocked({ mainKeys: [keypair.publicKeyHex] })
          .run();

        expect(p2pkProofs.length).toBeGreaterThan(0);

        // Verify the proofs are P2PK locked
        const firstProof = p2pkProofs[0];
        expect(firstProof?.secret).toBeDefined();
        const parsedSecret = JSON.parse(firstProof!.secret);
        expect(parsedSecret[0]).toBe('P2PK');
        expect(parsedSecret[1].data).toBe(keypair.publicKeyHex);

        // Create token
        const p2pkToken: Token = {
          mint: mintUrl,
          proofs: p2pkProofs,
        };

        // Get balance before receiving
        const amountBefore = await getMintTotalBalance(mgr!, mintUrl, testUnit);

        // Receive the P2PK token - this should automatically sign it
        await mgr!.wallet.receive(p2pkToken);

        // Verify balance increased
        const amountAfter = await getMintTotalBalance(mgr!, mintUrl, testUnit);
        expect(amountAfter).toBeGreaterThan(amountBefore);
        expect(amountAfter - amountBefore).toBeGreaterThanOrEqual(sendAmount - 10); // Allow for fees

        // Verify original P2PK proofs are now spent
        const proofStates = await senderWallet.checkProofsStates(p2pkProofs);
        const allSpent = proofStates.every((p: any) => p.state === 'SPENT');
        expect(allSpent).toBe(true);
      });

      it('should receive P2PK locked token created with cashu-ts', async () => {
        // Generate a keypair using the KeyRing API
        const keypair = await mgr!.keyring.generateKeyPair();
        expect(keypair.publicKeyHex).toBeDefined();
        expect('secretKey' in keypair).toBe(false);

        // Create a sender wallet with cashu-ts
        const senderWallet = new Wallet(createTestMint(mintUrl), { unit: testUnit });
        await senderWallet.loadMint();

        // Fund the sender wallet
        const senderQuote = await senderWallet.createMintQuote<MintQuoteBolt11Response>('bolt11', {
          amount: 100,
        });
        let quoteState = await senderWallet.checkMintQuoteBolt11(senderQuote.quote);
        let attempts = 0;
        while (quoteState.state !== 'PAID' && attempts <= 3) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          quoteState = await senderWallet.checkMintQuoteBolt11(senderQuote.quote);
          attempts++;
        }
        const senderProofs = await senderWallet.mintProofsBolt11(100, senderQuote.quote);
        expect(senderProofs.length).toBeGreaterThan(0);

        // Create P2PK locked token using cashu-ts send method with pubkey
        const sendAmount = 50;
        const { send: p2pkProofs } = await senderWallet.ops
          .send(sendAmount, senderProofs)
          .asLocked({ mainKeys: [keypair.publicKeyHex] })
          .run();

        expect(p2pkProofs.length).toBeGreaterThan(0);

        // Verify the proofs are P2PK locked
        const firstProof = p2pkProofs[0];
        expect(firstProof?.secret).toBeDefined();
        const parsedSecret = JSON.parse(firstProof!.secret);
        expect(parsedSecret[0]).toBe('P2PK');
        expect(parsedSecret[1].data).toBe(keypair.publicKeyHex);

        // Create token
        const p2pkToken: Token = {
          mint: mintUrl,
          proofs: p2pkProofs,
        };

        // Get balance before receiving
        const amountBefore = await getMintTotalBalance(mgr!, mintUrl, testUnit);

        // Receive the P2PK token - this should automatically sign it
        await mgr!.wallet.receive(p2pkToken);

        // Verify balance increased
        const amountAfter = await getMintTotalBalance(mgr!, mintUrl, testUnit);
        expect(amountAfter).toBeGreaterThan(amountBefore);
        expect(amountAfter - amountBefore).toBeGreaterThanOrEqual(sendAmount - 10); // Allow for fees

        // Verify original P2PK proofs are now spent
        const proofStates = await senderWallet.checkProofsStates(p2pkProofs);
        const allSpent = proofStates.every((p: any) => p.state === 'SPENT');
        expect(allSpent).toBe(true);
      });

      it('should fail to receive P2PK token without the private key', async () => {
        // Create a sender wallet with cashu-ts
        const senderSeed = crypto.getRandomValues(new Uint8Array(64));
        const senderWallet = new Wallet(createTestMint(mintUrl), {
          unit: testUnit,
          bip39seed: senderSeed,
        });
        await senderWallet.loadMint();

        // Fund the sender wallet
        const senderQuote = await senderWallet.createMintQuote<MintQuoteBolt11Response>('bolt11', {
          amount: 100,
        });
        let quoteState = await senderWallet.checkMintQuoteBolt11(senderQuote.quote);
        let attempts = 0;
        while (quoteState.state !== 'PAID' && attempts <= 3) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          quoteState = await senderWallet.checkMintQuoteBolt11(senderQuote.quote);
          attempts++;
        }
        const senderProofs = await senderWallet.mintProofsBolt11(
          100,
          senderQuote.quote,
          {},
          { type: 'deterministic', counter: 0 },
        );

        // Lock to a public key we don't have the private key for
        const fakePublicKey = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
        const { send: p2pkProofs } = await senderWallet.ops
          .send(50, senderProofs)
          .asLocked({ mainKeys: [fakePublicKey] })
          .run();

        const p2pkToken: Token = {
          mint: mintUrl,
          proofs: p2pkProofs,
        };

        // Should fail because we don't have the private key
        await expect(mgr!.wallet.receive(p2pkToken)).rejects.toThrow();
      });

      it('should send P2PK locked tokens using prepareSendP2pk', async () => {
        // Generate a keypair for the recipient
        const recipientKeypair = await mgr!.keyring.generateKeyPair();
        expect(recipientKeypair.publicKeyHex).toBeDefined();

        const amountBefore = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        // Send P2PK locked tokens using the new API
        const sendAmount = 30;
        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
          target: { type: 'p2pk', pubkey: recipientKeypair.publicKeyHex },
        });
        expect(preparedSend.state).toBe('prepared');
        expect(preparedSend.method).toBe('p2pk');

        const { token } = await mgr!.ops.send.execute(preparedSend.id);

        // Verify the token proofs are P2PK locked
        expect(token.proofs.length).toBeGreaterThan(0);
        const firstProof = token.proofs[0];
        expect(firstProof?.secret).toBeDefined();
        const parsedSecret: Secret = parseP2PKSecret(firstProof!.secret);
        expect(parsedSecret[0]).toBe('P2PK');
        expect(parsedSecret[1].data).toBe(recipientKeypair.publicKeyHex);

        // Balance should have decreased
        const amountAfter = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(amountAfter).toBeLessThan(amountBefore);

        // Receive the P2PK token (we have the private key)
        await mgr!.wallet.receive(token);

        // Balance should be restored (minus fees)
        const amountFinal = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(amountFinal).toBeGreaterThan(amountAfter);
      });

      it('should persist pending P2PK send operations across restart and recover them', async () => {
        const secretKey = crypto.getRandomValues(new Uint8Array(32));
        const recipientKeypair = await mgr!.keyring.addKeyPair(secretKey);
        const sendAmount = 30;

        const preparedSend = await mgr!.ops.send.prepare({
          mintUrl,
          amount: testAmount(sendAmount),
          target: { type: 'p2pk', pubkey: recipientKeypair.publicKeyHex },
        });
        const { operation, token } = await mgr!.ops.send.execute(preparedSend.id);

        const pendingBeforeRestart = await mgr!.ops.send.get(operation.id);
        expect(pendingBeforeRestart).toBeDefined();
        expect(pendingBeforeRestart?.state).toBe('pending');
        expect(pendingBeforeRestart?.method).toBe('p2pk');
        expect((pendingBeforeRestart as { methodData: { pubkey: string } }).methodData.pubkey).toBe(
          recipientKeypair.publicKeyHex,
        );
        const storedTokenBeforeRestart = pendingBeforeRestart as { token?: Token };
        expect(storedTokenBeforeRestart.token).toBeDefined();
        expect(storedTokenBeforeRestart.token?.proofs.length).toBeGreaterThan(0);

        await mgr!.dispose();
        mgr = undefined;

        mgr = await initializeCoco({
          repo: repositories!,
          seedGetter,
          logger,
          watchers: {
            mintOperationWatcher: { disabled: true },
            proofStateWatcher: { disabled: true },
          },
        });

        await mgr!.mint.addMint(mintUrl, { trusted: true });
        await mgr!.keyring.addKeyPair(secretKey);

        const pendingAfterRestart = await mgr!.ops.send.get(operation.id);
        expect(pendingAfterRestart).toBeDefined();
        expect(pendingAfterRestart?.state).toBe('pending');
        expect(pendingAfterRestart?.method).toBe('p2pk');
        expect((pendingAfterRestart as { methodData: { pubkey: string } }).methodData.pubkey).toBe(
          recipientKeypair.publicKeyHex,
        );

        const recoveredToken = (pendingAfterRestart as { token?: Token }).token;
        expect(recoveredToken).toBeDefined();
        expect(recoveredToken?.proofs.length).toBeGreaterThan(0);
        const parsedSecret: Secret = parseP2PKSecret(recoveredToken!.proofs[0]!.secret);
        expect(parsedSecret[0]).toBe('P2PK');
        expect(parsedSecret[1].data).toBe(recipientKeypair.publicKeyHex);

        const pendingOperations = await mgr!.ops.send.listInFlight();
        const recoveredPending = pendingOperations.find((pending) => pending.id === operation.id);
        expect(recoveredPending).toBeDefined();
        expect(recoveredPending?.method).toBe('p2pk');

        const finalizedPromise = waitForEvent<{ operationId: string }>(
          mgr!,
          'send:finalized',
          (payload) => payload.operationId === operation.id,
        );

        await mgr!.wallet.receive(recoveredToken ?? token);
        await mgr!.ops.send.recovery.run();
        await finalizedPromise;

        const finalizedOperation = await mgr!.ops.send.get(operation.id);
        expect(finalizedOperation?.state).toBe('finalized');
      });

      it('should handle multiple P2PK locked proofs in one token', async () => {
        // Generate a keypair using the KeyRing API
        const keypair = await mgr!.keyring.generateKeyPair();
        const keypair2 = await mgr!.keyring.generateKeyPair();

        // Create sender wallet
        const senderWallet = new Wallet(createTestMint(mintUrl), { unit: testUnit });
        await senderWallet.loadMint();
        const keyset = senderWallet.keyChain.getCheapestKeyset();

        // Fund sender with more amount
        const senderQuote = await senderWallet.createMintQuote<MintQuoteBolt11Response>('bolt11', {
          amount: 200,
        });
        let quoteState = await senderWallet.checkMintQuoteBolt11(senderQuote.quote);
        let attempts = 0;
        while (quoteState.state !== 'PAID' && attempts <= 3) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          quoteState = await senderWallet.checkMintQuoteBolt11(senderQuote.quote);
          attempts++;
        }
        const senderProofs = await senderWallet.mintProofsBolt11(200, senderQuote.quote);

        const outputData = [
          OutputData.createSingleP2PKData(
            { kind: 'P2PK', data: keypair.publicKeyHex },
            32,
            keyset.id,
          ),
          OutputData.createSingleP2PKData(
            { kind: 'P2PK', data: keypair2.publicKeyHex },
            32,
            keyset.id,
          ),
        ];

        const keepFactory: OutputDataFactory = (a, k) => OutputData.createSingleRandomData(a, k.id);
        const outputConfig: OutputConfig = {
          send: { type: 'custom', data: outputData },
          keep: { type: 'factory', factory: keepFactory },
        };
        // Create P2PK token with multiple proofs
        const { send: p2pkProofs } = await senderWallet.send(
          64,
          senderProofs,
          undefined,
          outputConfig,
        );
        // Create P2PK token with multiple proofs
        // const { send: p2pkProofs } = await senderWallet.ops
        //   .send(64, senderProofs)
        //   .asP2PK({ pubkey: [keypair.publicKeyHex, keypair2.publicKeyHex] })
        //   .keepAsRandom()
        //   .run();

        // Should have multiple proofs for 100 sats
        expect(p2pkProofs.length).toBeGreaterThan(1);

        const p2pkToken: Token = {
          mint: mintUrl,
          proofs: p2pkProofs,
        };

        const amountBefore = await getMintTotalBalance(mgr!, mintUrl, testUnit);

        // Receive all P2PK proofs at once
        await mgr!.wallet.receive(p2pkToken);

        const amountAfter = await getMintTotalBalance(mgr!, mintUrl, testUnit);
        expect(amountAfter - amountBefore).toBeGreaterThanOrEqual(50); // Allow for fees
      });
    });

    describe('Wallet Restore', () => {
      it('should restore the balance and the Output Counter from the Wallet Seed', async () => {
        const original = await createRepositories();
        const restored = await createRepositories();
        let restoredManager: Manager | undefined;
        try {
          mgr = await initializeCoco({ repo: original.repositories, seedGetter, logger });
          await mgr.mint.addMint(mintUrl, { trusted: true });
          await mintAmount(mgr, mintUrl, 100, testUnit);
          // A Send and its Receive leave spent outputs behind, which Restore must replay too.
          const { token } = await mgr.ops.send.execute(
            await mgr.ops.send.prepare({ mintUrl, amount: { amount: 10, unit: testUnit } }),
          );
          await mgr.ops.receive.execute(await mgr.ops.receive.prepare({ token }));
          const balance = await getMintTotalBalance(mgr, mintUrl, testUnit);
          const keysetIds = [
            ...new Set(
              (
                await original.repositories.proofRepository.getAvailableProofs(mintUrl, {
                  unit: testUnit,
                })
              ).map((proof) => proof.id),
            ),
          ];
          expect(balance).toBeGreaterThan(0);
          expect(keysetIds.length).toBeGreaterThan(0);

          // A new Coco Session for the same Wallet Seed, without any local proofs.
          restoredManager = await initializeCoco({
            repo: restored.repositories,
            seedGetter,
            logger,
          });
          expect(await getMintTotalBalance(restoredManager, mintUrl, testUnit)).toBe(0);
          await restoredManager.wallet.restore(mintUrl, { units: [testUnit] });

          expect(await getMintTotalBalance(restoredManager, mintUrl, testUnit)).toBe(balance);
          for (const keysetId of keysetIds) {
            const expected = await original.repositories.counterRepository.getCounter(
              mintUrl,
              keysetId,
            );
            const actual = await restored.repositories.counterRepository.getCounter(
              mintUrl,
              keysetId,
            );
            expect(expected?.counter).toBeGreaterThan(0);
            expect(actual?.counter).toBe(expected!.counter);
          }
        } finally {
          await restoredManager?.dispose();
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await restored.dispose();
          await original.dispose();
        }
      });

      it('should sweep a mint from another seed', async () => {
        const { repositories, dispose } = await createRepositories();
        try {
          mgr = await initializeCoco({
            repo: repositories,
            seedGetter,
            logger,
          });

          // Create a separate wallet with a different seed that has funds
          const toBeSweptSeed = crypto.getRandomValues(new Uint8Array(64));
          const baseWallet = new Wallet(createTestMint(mintUrl), {
            unit: testUnit,
            bip39seed: toBeSweptSeed,
          });
          await baseWallet.loadMint();

          // Create and pay mint quote
          const quote = await baseWallet.createMintQuote<MintQuoteBolt11Response>('bolt11', {
            amount: 100,
          });

          // Wait for quote to be marked as paid
          let quoteState = await baseWallet.checkMintQuoteBolt11(quote.quote);
          let attempts = 0;
          while (quoteState.state !== 'PAID' && attempts <= 3) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            quoteState = await baseWallet.checkMintQuoteBolt11(quote.quote);
            attempts++;
          }
          // Mint proofs to the wallet being swept
          const toBeSweptProofs = await baseWallet.mintProofsBolt11(
            100,
            quote.quote,
            {},
            { type: 'deterministic', counter: 0 },
          );
          expect(toBeSweptProofs.length).toBeGreaterThan(0);

          // Verify balance before sweep
          expect(await getMintTotalBalance(mgr, mintUrl, testUnit)).toBe(0);

          // Listen for proofs:saved events
          const sweepEvents: any[] = [];
          const unsubscribe = mgr!.on('proofs:saved', (payload) => {
            if (payload.mintUrl === mintUrl) {
              sweepEvents.push(payload);
            }
          });

          // Perform the sweep
          await mgr.wallet.sweep(mintUrl, toBeSweptSeed, { units: [testUnit] });

          // Verify balance increased (allowing for fees)
          const balanceAfter = await getMintTotalBalance(mgr, mintUrl, testUnit);
          expect(balanceAfter).toBeGreaterThan(0);
          expect(balanceAfter).toBeLessThanOrEqual(100);
          expect(balanceAfter).toBeGreaterThanOrEqual(95); // Allow up to 5 sat fee

          // Verify mint was added and trusted
          const isTrusted = await mgr.mint.isTrustedMint(mintUrl);
          expect(isTrusted).toBe(true);

          // Verify events were emitted
          expect(sweepEvents.length).toBeGreaterThan(0);

          // Verify original proofs are now spent
          const originalProofStates = await baseWallet.checkProofsStates(toBeSweptProofs);
          const allSpent = originalProofStates.every((p: any) => p.state === 'SPENT');
          expect(allSpent).toBe(true);

          unsubscribe();
        } finally {
          if (mgr) {
            await mgr.dispose();
            mgr = undefined;
          }
          await dispose();
        }
      });
    });

    runPaymentRequestFeeTests(options, runner, mintAmount);
    runPaymentRequestReceiveLifecycleTests(options, runner, mintAmount);
    runP2pkReceiveTests(options, runner, mintAmount);

    describe('Payment Requests', () => {
      let repositoriesDispose: (() => Promise<void>) | undefined;

      beforeEach(async () => {
        const { repositories, dispose } = await createRepositories();
        repositoriesDispose = dispose;
        mgr = await initializeCoco({
          repo: repositories,
          seedGetter,
          logger,
        });

        await mgr.mint.addMint(mintUrl, { trusted: true });

        // Fund the wallet
        await mintAmount(mgr!, mintUrl, 200, testUnit);
      });

      afterEach(async () => {
        if (repositoriesDispose) {
          await repositoriesDispose();
          repositoriesDispose = undefined;
        }
      });

      it('should process an inband payment request', async () => {
        const pr = new PaymentRequest({
          transport: [],
          id: 'test-request-id',
          amount: 50,
          unit: testUnit,
          mints: [mintUrl],
          description: 'Test payment',
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);

        expect(parsed.transport.type).toBe('inband');
        expectAmountEquals(expect, parsed.amount, 50);
        expect(parsed.allowedMints).toContain(mintUrl);
        expect(parsed.payableMints).toContain(mintUrl);
      });

      it('should process an HTTP POST payment request', async () => {
        const targetUrl = 'https://receiver.example.com/callback';
        const pr = new PaymentRequest({
          transport: [{ type: PaymentRequestTransportType.POST, target: targetUrl }],
          id: 'test-request-id-2',
          amount: 75,
          unit: testUnit,
          mints: [mintUrl],
          description: 'HTTP payment',
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);

        expect(parsed.transport.type).toBe('http');
        if (parsed.transport.type === 'http') {
          expect(parsed.transport.url).toBe(targetUrl);
        }
        expectAmountEquals(expect, parsed.amount, 75);
      });

      it('should process a payment request without amount', async () => {
        const pr = new PaymentRequest({
          transport: [],
          id: 'test-request-no-amount',
          unit: testUnit,
          mints: [mintUrl],
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);

        expect(parsed.transport.type).toBe('inband');
        expect(parsed.amount).toBe(undefined);
      });

      it('should handle inband payment request with amount in request', async () => {
        const pr = new PaymentRequest({
          transport: [],
          id: 'inband-with-amount',
          amount: 30,
          unit: testUnit,
          mints: [mintUrl],
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);
        expect(parsed.transport.type).toBe('inband');

        const amountBefore = await getMintSpendableBalance(mgr!, mintUrl, testUnit);

        let receivedToken: Token | undefined;
        if (parsed.transport.type === 'inband') {
          const transaction = await mgr!.paymentRequests.prepare(parsed, { mintUrl });
          const result = await mgr!.paymentRequests.execute(transaction);
          if (result.type === 'inband') {
            receivedToken = result.token;
          }
        }

        expect(receivedToken).toBeDefined();
        expect(receivedToken!.mint).toBe(mintUrl);
        expect(receivedToken!.proofs.length).toBeGreaterThan(0);

        const tokenAmount = Amount.sum(receivedToken!.proofs.map((p) => p.amount)).toNumber();
        expect(tokenAmount).toBeGreaterThanOrEqual(30);

        // Balance should have decreased
        const amountAfter = await getMintSpendableBalance(mgr!, mintUrl, testUnit);
        expect(amountAfter).toBeLessThan(amountBefore);
      });

      it('should handle inband payment request with amount as parameter', async () => {
        const pr = new PaymentRequest({
          transport: [],
          id: 'inband-no-amount',
          unit: testUnit,
          mints: [mintUrl],
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);
        expect(parsed.transport.type).toBe('inband');
        expect(parsed.amount).toBe(undefined);

        let receivedToken: Token | undefined;
        if (parsed.transport.type === 'inband') {
          const transaction = await mgr!.paymentRequests.prepare(parsed, {
            mintUrl,
            amount: testAmount(25),
          });
          const result = await mgr!.paymentRequests.execute(transaction);
          if (result.type === 'inband') {
            receivedToken = result.token;
          }
        }

        expect(receivedToken).toBeDefined();
        expect(receivedToken!.mint).toBe(mintUrl);

        const tokenAmount = Amount.sum(receivedToken!.proofs.map((p) => p.amount)).toNumber();
        expect(tokenAmount).toBeGreaterThanOrEqual(25);
      });

      it('should throw if mint is not in allowed mints list', async () => {
        const otherMintUrl = 'https://other-mint.example.com';
        const pr = new PaymentRequest({
          transport: [],
          id: 'wrong-mint-request',
          amount: 50,
          unit: testUnit,
          mints: [otherMintUrl],
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);

        expect(parsed.payableMints).toHaveLength(0);
        expect(parsed.allowedMints).toHaveLength(1);
        expect(parsed.allowedMints).toContain(otherMintUrl);

        if (parsed.transport.type === 'inband') {
          await expect(mgr!.paymentRequests.prepare(parsed, { mintUrl })).rejects.toThrow();
        }
      });

      it('should throw if amount is missing when preparing transaction', async () => {
        const pr = new PaymentRequest({
          transport: [],
          id: 'no-amount-request',
          unit: testUnit,
          mints: [mintUrl],
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);

        if (parsed.transport.type === 'inband') {
          // Not providing amount when request doesn't have one should throw
          await expect(mgr!.paymentRequests.prepare(parsed, { mintUrl })).rejects.toThrow();
        }
      });

      it('should decode Nostr payment requests for plugin delivery', async () => {
        const pr = new PaymentRequest({
          transport: [{ type: PaymentRequestTransportType.NOSTR, target: 'npub1...' }],
          id: 'nostr-request',
          amount: 50,
          unit: testUnit,
          mints: [mintUrl],
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);

        expect(parsed.transport.type).toBe('nostr');
        if (parsed.transport.type === 'nostr') {
          expect(parsed.transport.target).toBe('npub1...');
        }
        expect(parsed.amount?.equals(Amount.from(50))).toBe(true);
      });

      it('should complete full payment request flow with token reuse', async () => {
        // Create inband payment request
        const pr = new PaymentRequest({
          transport: [],
          id: 'full-flow-test',
          amount: 40,
          unit: testUnit,
          mints: [mintUrl],
        });
        const encoded = pr.toEncodedRequest();

        // Process the payment request
        const parsed = await mgr!.paymentRequests.parse(encoded);
        expect(parsed.transport.type).toBe('inband');

        // Prepare and handle the payment request
        let sentToken: Token | undefined;
        if (parsed.transport.type === 'inband') {
          const transaction = await mgr!.paymentRequests.prepare(parsed, { mintUrl });
          const result = await mgr!.paymentRequests.execute(transaction);
          if (result.type === 'inband') {
            sentToken = result.token;
          }
        }

        expect(sentToken).toBeDefined();

        // The token should be receivable (simulate receiver getting the token)
        const balanceBefore = await getMintTotalBalance(mgr!, mintUrl, testUnit);
        await mgr!.wallet.receive(sentToken!);
        const balanceAfter = await getMintTotalBalance(mgr!, mintUrl, testUnit);

        // Balance should increase after receiving
        expect(balanceAfter - balanceBefore).toBeGreaterThan(0);
      });

      it('should execute inband payment requests through manager.paymentRequests', async () => {
        const pr = new PaymentRequest({
          transport: [],
          id: 'legacy-wallet-api',
          amount: 20,
          unit: testUnit,
          mints: [mintUrl],
        });
        const encoded = pr.toEncodedRequest();

        const parsed = await mgr!.paymentRequests.parse(encoded);
        const transaction = await mgr!.paymentRequests.prepare(parsed, { mintUrl });

        let receivedToken: Token | undefined;
        const result = await mgr!.paymentRequests.execute(transaction);
        if (result.type === 'inband') {
          receivedToken = result.token;
        }

        expect(receivedToken).toBeDefined();
      });
    });
  });
}
