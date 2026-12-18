import {
  Amount,
  type MintQuoteBolt11Response,
  type MintQuoteOnchainResponse,
} from '@cashu/cashu-ts';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { deferred } from '../fixtures/MintSwapRuntime.ts';
import { EventBus } from '../../events/EventBus.ts';
import type { CoreEvents } from '../../events/types.ts';
import {
  MintOperationWatcherService,
  type MintOperationWatcherOptions,
} from '../../services/watchers/MintOperationWatcherService.ts';
import type { MintService } from '../../services/MintService.ts';
import type { MintOperationService } from '../../operations/mint/MintOperationService.ts';
import type {
  FailedMintOperation,
  FinalizedMintOperation,
  MintOperation,
  PendingMintOperation,
} from '../../operations/mint/MintOperation.ts';
import { mintQuoteToMethodSnapshot, type MintQuote } from '../../models/MintQuote.ts';
import type { Logger } from '../../logging/Logger.ts';
import { NullLogger } from '../../logging/NullLogger.ts';
import { QuoteLifecycle } from '../../quotes/QuoteLifecycle.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import { SubscriptionManager } from '../../infra/SubscriptionManager.ts';
import { MeltHandlerProvider } from '../../infra/handlers/melt/index.ts';
import { MintBolt11Handler, MintHandlerProvider } from '../../infra/handlers/mint/index.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import type { KeyRingService } from '../../services/KeyRingService.ts';
import type { WalletService } from '../../services/WalletService.ts';
import { testMintInfo } from '../fixtures/MintMetadata.ts';
import { createMintServiceForMetadata } from '../fixtures/MintMetadataRefresh.ts';
import {
  cashuNormalizedBolt11Fixture,
  mintQuoteFromBolt11Fixture,
  mintQuoteFromBolt12Fixture,
  mintQuoteFromOnchainFixture,
} from '../normalizedMintQuoteFixtures.ts';
import { waitFor } from '../waitFor.ts';

describe('MintOperationWatcherService', () => {
  const mintUrl = 'https://mint.test';
  const quoteId = 'quote-1';

  let bus: EventBus<CoreEvents>;
  let subscribe: Mock<any>;
  let unsubscribe: Mock<any>;
  let subscribed: ReturnType<typeof deferred<void>>;
  let unsubscribed: ReturnType<typeof deferred<void>>;
  let callback:
    | ((payload: MintQuoteBolt11Response | MintQuoteOnchainResponse | any) => Promise<void>)
    | undefined;

  const waitForSubscribeCalls = async (count: number) => {
    for (let attempt = 0; attempt < 50 && subscribe.mock.calls.length < count; attempt++) {
      await Promise.resolve();
    }
    expect(subscribe).toHaveBeenCalledTimes(count);
  };

  const makePendingOperation = (): PendingMintOperation => ({
    id: 'mint-op-1',
    state: 'pending',
    mintUrl,
    method: 'bolt11',
    methodData: {},
    amount: Amount.from(10),
    unit: 'sat',
    quoteId,
    request: 'lnbc1test',
    expiry: Math.floor(Date.now() / 1000) + 3600,
    outputData: '{"keep":[],"send":[]}' as unknown as PendingMintOperation['outputData'],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const makeFailedOperation = (operation = makePendingOperation()): FailedMintOperation => ({
    ...operation,
    state: 'failed',
    updatedAt: Date.now(),
    error: 'Quote response failed validation',
    terminalFailure: {
      reason: 'Quote response failed validation',
      code: 'invalid_quote',
      retryable: false,
      observedAt: Date.now(),
    },
  });

  const makeOnchainOperation = (): PendingMintOperation<'onchain'> =>
    ({
      id: 'mint-op-onchain-1',
      state: 'pending',
      mintUrl,
      method: 'onchain',
      methodData: {},
      amount: Amount.from(10),
      unit: 'sat',
      quoteId,
      request: 'bc1ptest',
      expiry: Math.floor(Date.now() / 1000) + 3600,
      outputData: '{"keep":[],"send":[]}' as unknown as PendingMintOperation['outputData'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }) as PendingMintOperation<'onchain'>;

  const makeBolt12Operation = (): PendingMintOperation<'bolt12'> =>
    ({
      id: 'mint-op-bolt12-1',
      state: 'pending',
      mintUrl,
      method: 'bolt12',
      methodData: {},
      amount: Amount.from(10),
      unit: 'sat',
      quoteId,
      request: 'lno1offer',
      expiry: Math.floor(Date.now() / 1000) + 3600,
      outputData: '{"keep":[],"send":[]}' as unknown as PendingMintOperation['outputData'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }) as PendingMintOperation<'bolt12'>;

  const makeBolt11Quote = (): MintQuote<'bolt11'> => ({
    mintUrl,
    method: 'bolt11',
    quoteId,
    quote: quoteId,
    request: 'lnbc1test',
    amount: Amount.from(10),
    unit: 'sat',
    expiry: Math.floor(Date.now() / 1000) + 3600,
    state: 'UNPAID',
    reusable: false,
    amountPaid: Amount.zero(),
    amountIssued: Amount.zero(),
    remoteUpdatedAt: null,
    quoteData: {
      amount: Amount.from(10),
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const makeOnchainQuote = (): MintQuote<'onchain'> => ({
    mintUrl,
    method: 'onchain',
    quoteId,
    quote: quoteId,
    request: 'bc1ptest',
    unit: 'sat',
    expiry: Math.floor(Date.now() / 1000) + 3600,
    reusable: true,
    amountPaid: Amount.zero(),
    amountIssued: Amount.zero(),
    remoteUpdatedAt: null,
    quoteData: {
      pubkey: 'pubkey-1',
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const makeBolt12Quote = (expiry: number | null = 0): MintQuote<'bolt12'> => ({
    mintUrl,
    method: 'bolt12',
    quoteId,
    quote: quoteId,
    request: 'lno1offer',
    unit: 'sat',
    expiry,
    reusable: true,
    amountPaid: Amount.zero(),
    amountIssued: Amount.zero(),
    remoteUpdatedAt: null,
    quoteData: {
      pubkey: 'pubkey-1',
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const makeQuoteLifecycle = (
    overrides: Partial<
      Pick<
        QuoteLifecycle,
        'getPendingMintQuotes' | 'getMintQuote' | 'recordWatchedMintQuoteSnapshot'
      >
    > = {},
  ): QuoteLifecycle =>
    ({
      getPendingMintQuotes: mock(async () => []),
      getMintQuote: mock(async () => null),
      recordWatchedMintQuoteSnapshot: mock(async () => makeBolt11Quote()),
      ...overrides,
    }) as unknown as QuoteLifecycle;

  const makeWatcher = ({
    mintService = { isTrustedMint: mock(async () => true) } as unknown as MintService,
    mintOperations = {} as unknown as MintOperationService,
    quoteLifecycle = makeQuoteLifecycle(),
    logger = new NullLogger(),
    options,
  }: {
    mintService?: MintService;
    mintOperations?: MintOperationService;
    quoteLifecycle?: QuoteLifecycle;
    logger?: Logger;
    options?: MintOperationWatcherOptions;
  } = {}): MintOperationWatcherService =>
    new MintOperationWatcherService(
      {
        subscribeBatch: async (url, kind, filters, next) => {
          const remaining = new Set(filters);
          const sub = await subscribe(url, kind, remaining, next);
          let stopping: Promise<void> | undefined;
          return {
            subId: sub.subId,
            unsubscribe: sub.unsubscribe,
            removeFilter: async (filter: string) => {
              remaining.delete(filter);
              if (remaining.size === 0) {
                stopping ??= Promise.resolve().then(() => sub.unsubscribe());
                await stopping;
              }
            },
          };
        },
      },
      mintService,
      mintOperations,
      quoteLifecycle,
      bus,
      logger,
      options,
    );

  beforeEach(() => {
    bus = new EventBus<CoreEvents>();
    subscribed = deferred();
    unsubscribed = deferred();
    unsubscribe = mock(async () => unsubscribed.resolve());
    callback = undefined;
    subscribe = mock(
      async (
        _mintUrl: string,
        _kind: string,
        _filters: ReadonlySet<string>,
        next: (payload: MintQuoteBolt11Response | MintQuoteOnchainResponse | any) => Promise<void>,
      ) => {
        callback = next;
        subscribed.resolve();
        return { subId: 'sub-1', unsubscribe };
      },
    );
  });

  it('keeps recovery observation registered while another owner removal awaits trust', async () => {
    const entered = deferred();
    const release = deferred();
    let removing = false;
    const watcher = makeWatcher({
      mintService: {
        isTrustedMint: async () => {
          if (!removing) return true;
          entered.resolve();
          await release.promise;
          return false;
        },
      } as unknown as MintService,
    });
    await watcher.start();
    const identity = { mintUrl, method: 'bolt11' as const, quoteId };
    const first = { kind: 'mint-swap' as const, id: 'first', recovery: true };
    const next = { kind: 'mint-swap' as const, id: 'next', recovery: true };
    await watcher.registerInterest({ ...identity, owner: { kind: 'canonical', id: 'canonical' } });
    await watcher.registerInterest({ ...identity, owner: first });
    removing = true;
    const removal = watcher.removeInterest(first);
    await entered.promise;
    await watcher.registerInterest({ ...identity, owner: next });
    release.resolve();
    await removal;
    try {
      expect(unsubscribe).not.toHaveBeenCalled();
      await waitForSubscribeCalls(1);
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(watcher.hasRecoveryInterest(identity)).toBe(true);
    } finally {
      await watcher.stop();
    }
  });

  it('makes overlapping stop calls wait for the same subscription cleanup', async () => {
    const entered = deferred();
    const release = deferred();
    unsubscribe.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
    });
    const watcher = makeWatcher();
    await watcher.start();
    await watcher.registerInterest({
      mintUrl,
      method: 'bolt11',
      quoteId,
      owner: { kind: 'mint-swap', id: 'parent', recovery: true },
    });
    await waitForSubscribeCalls(1);
    const first = watcher.stop();
    await entered.promise;
    let secondFinished = false;
    const second = watcher.stop().then(() => {
      secondFinished = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    const finishedBeforeCleanup = secondFinished;
    release.resolve();
    await Promise.all([first, second]);
    expect(finishedBeforeCleanup).toBe(false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('joins a canonical batch without adding a singleton or removing its other owners', async () => {
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes: async () => [
          makeBolt11Quote(),
          { ...makeBolt11Quote(), quoteId: 'second' },
        ],
      }),
    });
    await watcher.start();
    const owner = { kind: 'mint-swap' as const, id: 'parent', recovery: true };
    await watcher.registerInterest({ mintUrl: `${mintUrl}/`, method: 'bolt11', quoteId, owner });
    await watcher.registerInterest({ mintUrl, method: 'bolt11', quoteId, owner });
    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe.mock.calls[0]![2]).toEqual(new Set([quoteId, 'second']));
    await watcher.removeInterest(owner);
    expect(unsubscribe).not.toHaveBeenCalled();
    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('cleans late subscription acquisition and coalesces concurrent owners', async () => {
    let resolveStart!: (value: { subId: string; unsubscribe: typeof unsubscribe }) => void;
    let entered!: () => void;
    const arrival = new Promise<void>((resolve) => (entered = resolve));
    subscribe.mockImplementation(async () => {
      entered();
      return new Promise((resolve) => (resolveStart = resolve));
    });
    const watcher = makeWatcher();
    await watcher.start();
    const interest = {
      mintUrl,
      method: 'bolt11' as const,
      quoteId,
      owner: { kind: 'mint-swap' as const, id: 'parent', recovery: true },
    };
    const first = watcher.registerInterest(interest);
    await arrival;
    const second = watcher.registerInterest({
      ...interest,
      owner: { ...interest.owner, id: 'other' },
    });
    let stopped = false;
    const stopping = watcher.stop().then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false);
    resolveStart({ subId: 'late', unsubscribe });
    await Promise.all([first, second, stopping]);
    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(watcher.hasRecoveryInterest(interest)).toBe(false);
  });

  it('reports a retired setup failure and acquires one replacement for overlapping owners', async () => {
    const entered = deferred();
    const release = deferred();
    subscribe.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new Error('Subscription failed');
    });
    const logger = new NullLogger();
    logger.warn = mock(() => {});
    const watcher = makeWatcher({ logger, options: { watchExistingPendingOnStart: false } });
    await watcher.start();
    const owner = { kind: 'mint-swap' as const, id: 'swap', recovery: true };
    const identity = { mintUrl, method: 'bolt11' as const, quoteId };
    watcher.registerInterest({ ...identity, owner });
    await entered.promise;
    const removal = watcher.removeInterest(owner);
    const operation = makePendingOperation();
    bus.emit('mint-op:pending', { mintUrl, operationId: operation.id, operation });
    bus.emit('mint-quote:updated', { ...identity, quote: makeBolt11Quote() });
    watcher.registerInterest({ ...identity, owner });
    expect(subscribe).toHaveBeenCalledTimes(1);
    release.resolve();
    await removal;
    await subscribed.promise;
    await watcher.removeInterest(owner);
    await watcher.stop();
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to start mint quote watch',
      expect.objectContaining({ owners: [] }),
    );
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('does not restart a completed quote when an owner refreshes its interest', async () => {
    const complete = {
      ...makeBolt11Quote(),
      state: 'ISSUED' as const,
      amountPaid: Amount.from(10),
      amountIssued: Amount.from(10),
    };
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({ getMintQuote: async () => complete }),
    });
    await watcher.start();
    const interest = {
      mintUrl,
      method: 'bolt11' as const,
      quoteId,
      owner: { kind: 'mint-swap' as const, id: 'parent', recovery: true },
    };
    await watcher.registerInterest(interest);
    await watcher.registerInterest(interest);
    expect(subscribe).not.toHaveBeenCalled();
    await watcher.removeInterest(interest.owner);
    await watcher.stop();
  });

  it('watches existing pending canonical mint quotes on startup', async () => {
    const quote = makeBolt11Quote();
    const onchainQuote = makeOnchainQuote();
    const getPendingMintQuotes = mock(async () => [quote, onchainQuote]);
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes,
      }),
      options: { watchExistingPendingOnStart: false },
    });

    await watcher.start();

    expect(getPendingMintQuotes).toHaveBeenCalledWith();
    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'bolt11_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );
    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'onchain_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );

    await watcher.stop();
  });

  it('watches pending canonical onchain mint quotes', async () => {
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes: mock(async () => [makeOnchainQuote()]),
      }),
      options: { watchExistingPendingOnStart: false },
    });

    await watcher.start();

    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'onchain_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );

    await watcher.stop();
  });

  it('watches a pending canonical BOLT12 quote with no-expiry sentinel on startup', async () => {
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes: mock(async () => [makeBolt12Quote()]),
      }),
      options: { watchExistingPendingOnStart: false },
    });

    await watcher.start();

    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'bolt12_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );

    await watcher.stop();
  });

  it('keeps null-expiry BOLT12 quote behavior unchanged on startup', async () => {
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes: mock(async () => [makeBolt12Quote(null)]),
      }),
      options: { watchExistingPendingOnStart: false },
    });

    await watcher.start();

    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'bolt12_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );

    await watcher.stop();
  });

  it('watches a pending canonical onchain quote with no-expiry sentinel on startup', async () => {
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes: mock(async () => [{ ...makeOnchainQuote(), expiry: 0 }]),
      }),
      options: { watchExistingPendingOnStart: false },
    });

    await watcher.start();

    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'onchain_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );

    await watcher.stop();
  });

  it('watches expired canonical mint quotes on startup', async () => {
    const expiredQuote = {
      ...makeBolt11Quote(),
      expiry: Math.floor(Date.now() / 1000) - 1,
    };
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes: mock(async () => [expiredQuote]),
      }),
      options: { watchExistingPendingOnStart: false },
    });

    await watcher.start();

    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'bolt11_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );

    await watcher.stop();
  });

  it('watches pending onchain mint operations', async () => {
    const watcher = makeWatcher({
      mintOperations: {
        getPendingOperations: mock(async () => [makeOnchainOperation()]),
      } as unknown as MintOperationService,
      options: { watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();

    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'onchain_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );

    await watcher.stop();
  });

  it('watches canonical quotes from accounting when compatibility state disagrees', async () => {
    const quote = { ...makeBolt11Quote(), state: 'ISSUED' as const };
    const watcher = makeWatcher({
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-quote:updated', {
      mintUrl,
      method: 'bolt11',
      quoteId,
      quote,
    });

    await subscribed.promise;
    expect(subscribe).toHaveBeenCalledWith(
      mintUrl,
      'bolt11_mint_quote',
      new Set([quoteId]),
      expect.any(Function),
    );

    await watcher.stop();
  });

  it('records paid accounting even when the compatibility state contradicts it', async () => {
    const operation = makePendingOperation();
    const observePendingOperation = mock(async () => {
      throw new Error('should not re-check');
    });
    const recordWatchedMintQuoteSnapshot = mock(
      async (_mintUrl: string, _method: string, quote: MintQuoteBolt11Response) => ({
        mintUrl,
        method: 'bolt11' as const,
        quoteId: quote.quote,
        quote: quote.quote,
        request: quote.request,
        amount: quote.amount,
        unit: quote.unit,
        expiry: quote.expiry,
        state: quote.state,
        reusable: false as const,
        amountPaid: Amount.from(quote.amount_paid),
        amountIssued: Amount.from(quote.amount_issued),
        remoteUpdatedAt: quote.updated_at,
        quoteData: {
          amount: quote.amount,
        },
        createdAt: operation.createdAt,
        updatedAt: Date.now(),
      }),
    );
    const getOperation = mock(async () => {
      throw new Error('should not need an operation');
    });

    const watcher = makeWatcher({
      mintOperations: {
        observePendingOperation,
        getOperation,
      } as unknown as MintOperationService,
      quoteLifecycle: makeQuoteLifecycle({
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: operation.request,
      amount: operation.amount,
      unit: operation.unit,
      expiry: operation.expiry,
      state: 'UNPAID',
      amount_paid: operation.amount,
      amount_issued: Amount.zero(),
      updated_at: 20,
    });

    expect(getOperation).not.toHaveBeenCalled();
    expect(observePendingOperation).not.toHaveBeenCalled();
    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledWith(
      mintUrl,
      'bolt11',
      expect.objectContaining({
        quote: quoteId,
        state: 'UNPAID',
        amount_paid: operation.amount,
        amount_issued: Amount.zero(),
      }),
    );
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('records expired unpaid subscription updates and keeps watching', async () => {
    const operation = makePendingOperation();
    const recordWatchedMintQuoteSnapshot = mock(async () => makeBolt11Quote());

    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: operation.request,
      amount: operation.amount,
      unit: operation.unit,
      expiry: Math.floor(Date.now() / 1000) - 1,
      state: 'UNPAID',
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledWith(
      mintUrl,
      'bolt11',
      expect.objectContaining({ quote: quoteId, state: 'UNPAID' }),
    );
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('stops on issued accounting even when the compatibility state contradicts it', async () => {
    const operation = makePendingOperation();
    const recordWatchedMintQuoteSnapshot = mock(
      async (_mintUrl: string, _method: string, quote: MintQuoteBolt11Response) => ({
        mintUrl,
        method: 'bolt11' as const,
        quoteId: quote.quote,
        quote: quote.quote,
        request: quote.request,
        amount: quote.amount,
        unit: quote.unit,
        expiry: quote.expiry,
        state: quote.state,
        reusable: false as const,
        amountPaid: Amount.from(quote.amount_paid),
        amountIssued: Amount.from(quote.amount_issued),
        remoteUpdatedAt: quote.updated_at,
        quoteData: {
          amount: quote.amount,
        },
        createdAt: operation.createdAt,
        updatedAt: Date.now(),
      }),
    );

    const watcher = makeWatcher({
      mintOperations: {
        getOperation: mock(async () => operation),
      } as unknown as MintOperationService,
      quoteLifecycle: makeQuoteLifecycle({
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: operation.request,
      amount: operation.amount,
      unit: operation.unit,
      expiry: operation.expiry,
      state: 'PAID',
      amount_paid: operation.amount,
      amount_issued: operation.amount,
      updated_at: 21,
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledWith(
      mintUrl,
      'bolt11',
      expect.objectContaining({
        quote: quoteId,
        state: 'PAID',
        amount_paid: operation.amount,
        amount_issued: operation.amount,
      }),
    );
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    await watcher.stop();
  });

  it('keeps watching after invalid issuance accounting', async () => {
    const operation = makePendingOperation();
    const recordWatchedMintQuoteSnapshot = mock(async () => {
      throw new Error('Invalid Mint Quote Accounting');
    });
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: operation.request,
      amount: operation.amount,
      unit: operation.unit,
      expiry: operation.expiry,
      state: 'ISSUED',
      amount_paid: Amount.from(9),
      amount_issued: operation.amount,
      updated_at: 21,
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('creates one subscription for canonical and operation interest in the same quote', async () => {
    const quote = makeBolt11Quote();
    const operation = makePendingOperation();

    const watcher = makeWatcher({
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });
    bus.emit('mint-quote:updated', {
      mintUrl,
      method: 'bolt11',
      quoteId,
      quote,
    });

    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    await watcher.stop();
  });

  it('records complete onchain subscription payloads', async () => {
    const operation = makeOnchainOperation();
    const recordWatchedMintQuoteSnapshot = mock(async () => makeOnchainQuote());

    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: operation.request,
      unit: operation.unit,
      expiry: operation.expiry,
      pubkey: 'pubkey-1',
      amount_paid: Amount.from(10),
      amount_issued: Amount.zero(),
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledWith(
      mintUrl,
      'onchain',
      expect.objectContaining({
        quote: quoteId,
        amount_paid: Amount.from(10),
        amount_issued: Amount.zero(),
      }),
    );
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('keeps watching after a BOLT12 update with no-expiry sentinel', async () => {
    const quote = makeBolt12Quote();
    const recordWatchedMintQuoteSnapshot = mock(async () => quote);
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes: mock(async () => [quote]),
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false },
    });

    await watcher.start();
    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: quote.request,
      unit: quote.unit,
      expiry: 0,
      pubkey: quote.quoteData.pubkey,
      amount_paid: Amount.from(10),
      amount_issued: Amount.zero(),
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledWith(
      mintUrl,
      'bolt12',
      expect.objectContaining({ quote: quoteId, expiry: 0 }),
    );
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('records BOLT12 accounting and keeps watching after expiry', async () => {
    const quote = makeBolt12Quote(Math.floor(Date.now() / 1000) - 1);
    const recordWatchedMintQuoteSnapshot = mock(async () => quote);
    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        getPendingMintQuotes: mock(async () => [quote]),
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false },
    });

    await watcher.start();
    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: quote.request,
      unit: quote.unit,
      expiry: quote.expiry,
      pubkey: quote.quoteData.pubkey,
      amount_paid: Amount.from(10),
      amount_issued: Amount.zero(),
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledWith(
      mintUrl,
      'bolt12',
      expect.objectContaining({ quote: quoteId, expiry: quote.expiry }),
    );
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('passes incomplete onchain payloads to canonical validation without stopping the watch', async () => {
    const operation = makeOnchainOperation();
    const recordWatchedMintQuoteSnapshot = mock(async () => makeOnchainQuote());

    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: operation.request,
      unit: operation.unit,
      expiry: operation.expiry,
      amount_paid: Amount.from(10),
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledWith(
      mintUrl,
      'onchain',
      expect.objectContaining({ quote: quoteId }),
    );
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('passes incomplete onchain payloads after expiry to canonical validation', async () => {
    const operation = makeOnchainOperation();
    const recordWatchedMintQuoteSnapshot = mock(async () => makeOnchainQuote());

    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: operation.request,
      unit: operation.unit,
      expiry: Math.floor(Date.now() / 1000) - 1,
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledWith(
      mintUrl,
      'onchain',
      expect.objectContaining({ quote: quoteId }),
    );
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('does not stop onchain quote watching when amount_paid equals amount_issued', async () => {
    const operation = makeOnchainOperation();
    const recordWatchedMintQuoteSnapshot = mock(async () => makeOnchainQuote());

    const watcher = makeWatcher({
      quoteLifecycle: makeQuoteLifecycle({
        recordWatchedMintQuoteSnapshot,
      }),
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    await waitForSubscribeCalls(1);
    if (!callback) {
      throw new Error('Expected watcher subscription callback');
    }

    await callback({
      quote: quoteId,
      request: operation.request,
      unit: operation.unit,
      expiry: operation.expiry,
      pubkey: 'pubkey-1',
      amount_paid: Amount.from(10),
      amount_issued: Amount.from(10),
    });

    expect(recordWatchedMintQuoteSnapshot).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
  });

  it('keeps onchain balance quote watches after operation finalization', async () => {
    const operation = makeOnchainOperation();

    const watcher = makeWatcher({
      mintOperations: {
        getPendingOperations: mock(async () => [operation]),
      } as unknown as MintOperationService,
      options: { watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    bus.emit('mint-op:finalized', {
      mintUrl,
      operationId: operation.id,
      operation: { ...operation, state: 'finalized' },
    });

    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('does not unsubscribe while canonical interest remains after an operation finalizes', async () => {
    const quote = makeBolt11Quote();
    const operation = makePendingOperation();

    const watcher = makeWatcher({
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-quote:updated', {
      mintUrl,
      method: 'bolt11',
      quoteId,
      quote,
    });
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });

    bus.emit('mint-op:finalized', {
      mintUrl,
      operationId: operation.id,
      operation: { ...operation, state: 'finalized' },
    });

    await subscribed.promise;
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps canonical quote watching when all operation interests finalize', async () => {
    const first = makePendingOperation();
    const second = { ...makePendingOperation(), id: 'mint-op-2' };

    const watcher = makeWatcher({
      mintOperations: {
        getPendingOperations: mock(async () => [first, second]),
      } as unknown as MintOperationService,
      options: { watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();

    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    bus.emit('mint-op:finalized', {
      mintUrl,
      operationId: first.id,
      operation: { ...first, state: 'finalized' },
    });
    expect(unsubscribe).not.toHaveBeenCalled();

    bus.emit('mint-op:finalized', {
      mintUrl,
      operationId: second.id,
      operation: { ...second, state: 'finalized' },
    });
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps canonical quote watching when an operation fails', async () => {
    const operation = makePendingOperation();

    const watcher = makeWatcher({
      mintOperations: {
        getPendingOperations: mock(async () => [operation]),
      } as unknown as MintOperationService,
      options: { watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    bus.emit('mint-op:failed', {
      mintUrl,
      operationId: operation.id,
      operation: makeFailedOperation(operation),
    });

    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps quote watching when an operation starts executing', async () => {
    const operation = makePendingOperation();

    const watcher = makeWatcher({
      mintOperations: {
        getPendingOperations: mock(async () => [operation]),
      } as unknown as MintOperationService,
      options: { watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    bus.emit('mint-op:executing', {
      mintUrl,
      operationId: operation.id,
      operation: { ...operation, state: 'executing' } as unknown as MintOperation,
    });

    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('publishes canonical completion before cleanup and drains the retired handle', async () => {
    const cleanup = deferred();
    unsubscribe.mockImplementationOnce(async () => {
      unsubscribed.resolve();
      await cleanup.promise;
    });
    const operation = makePendingOperation();
    const completedQuote: MintQuote<'bolt11'> = {
      ...makeBolt11Quote(),
      state: 'ISSUED',
      amountPaid: Amount.from(10),
      amountIssued: Amount.from(10),
    };

    const watcher = makeWatcher({
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });
    await subscribed.promise;
    expect(subscribe).toHaveBeenCalledTimes(1);

    bus.emit('mint-quote:updated', {
      mintUrl,
      method: 'bolt11',
      quoteId,
      quote: completedQuote,
    });

    await unsubscribed.promise;
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = watcher.stop().then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    cleanup.resolve();
    await stopping;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('releases quote watches when the mint is untrusted', async () => {
    const operation = makePendingOperation();

    const watcher = makeWatcher({
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });
    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    await watcher.handleMintUntrusted(mintUrl);

    expect(unsubscribe).toHaveBeenCalledTimes(1);

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps BOLT12 quote watching across operation executing, finalized and failed events', async () => {
    const operation = makeBolt12Operation();

    const watcher = makeWatcher({
      mintOperations: {
        getPendingOperations: mock(async () => [operation]),
      } as unknown as MintOperationService,
      options: { watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    await waitForSubscribeCalls(1);
    expect(subscribe).toHaveBeenCalledTimes(1);

    bus.emit('mint-op:executing', {
      mintUrl,
      operationId: operation.id,
      operation: { ...operation, state: 'executing' } as unknown as MintOperation,
    });
    bus.emit('mint-op:finalized', {
      mintUrl,
      operationId: operation.id,
      operation: { ...operation, state: 'finalized' } as unknown as FinalizedMintOperation,
    });
    bus.emit('mint-op:failed', {
      mintUrl,
      operationId: operation.id,
      operation: makeFailedOperation(operation as unknown as PendingMintOperation),
    });

    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  const expectWatchKeptWhenOperationEventArrivesDuringAcquisition = async (
    emitOperationEvent: (operation: PendingMintOperation) => void,
  ) => {
    const operation = makePendingOperation();
    const release = deferred();
    const acquired = deferred();
    subscribe.mockImplementationOnce(async () => {
      subscribed.resolve();
      await release.promise;
      acquired.resolve();
      return { subId: 'sub-1', unsubscribe };
    });

    const watcher = makeWatcher({
      options: { watchExistingPendingOnStart: false, watchExistingPendingQuotesOnStart: false },
    });

    await watcher.start();
    bus.emit('mint-op:pending', {
      mintUrl,
      operationId: operation.id,
      operation,
    });
    await subscribed.promise;
    expect(subscribe).toHaveBeenCalledTimes(1);

    emitOperationEvent(operation);

    release.resolve();
    await acquired.promise;
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  };

  it('keeps the quote watch when an operation starts executing while subscription is being acquired', async () => {
    await expectWatchKeptWhenOperationEventArrivesDuringAcquisition((operation) =>
      bus.emit('mint-op:executing', {
        mintUrl,
        operationId: operation.id,
        operation: { ...operation, state: 'executing' } as unknown as MintOperation,
      }),
    );
  });

  it('keeps the quote watch when an operation finalizes while subscription is being acquired', async () => {
    await expectWatchKeptWhenOperationEventArrivesDuringAcquisition((operation) =>
      bus.emit('mint-op:finalized', {
        mintUrl,
        operationId: operation.id,
        operation: { ...operation, state: 'finalized' },
      }),
    );
  });

  it('keeps the quote watch when an operation fails while subscription is being acquired', async () => {
    await expectWatchKeptWhenOperationEventArrivesDuringAcquisition((operation) =>
      bus.emit('mint-op:failed', {
        mintUrl,
        operationId: operation.id,
        operation: makeFailedOperation(operation),
      }),
    );
  });

  it('reports background activation failures from registered interests', async () => {
    const error = mock(() => {});
    const logger = new NullLogger();
    logger.error = error;
    const watcher = new MintOperationWatcherService(
      {
        subscribeBatch: async (url, kind, filters, next) => {
          const remaining = new Set(filters);
          const sub = await subscribe(url, kind, remaining, next);
          return {
            subId: sub.subId,
            unsubscribe: sub.unsubscribe,
            removeFilter: async () => {},
          };
        },
      },
      { isTrustedMint: mock(async () => true) } as unknown as MintService,
      { getPendingOperations: mock(async () => []) } as unknown as MintOperationService,
      makeQuoteLifecycle(),
      bus,
      logger,
    );
    await watcher.start();

    watcher.registerInterest({
      mintUrl: 'not a url',
      method: 'bolt11',
      quoteId,
      owner: { kind: 'mint-swap', id: 'invalid', recovery: false },
    });
    await watcher.stop();

    expect(error).toHaveBeenCalledTimes(1);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('acquires one subscription per quote when many pending operations share it', async () => {
    const operations = Array.from({ length: 101 }, (_, index) => ({
      ...makeBolt12Operation(),
      id: `mint-op-bolt12-${index}`,
    }));
    const watcher = makeWatcher({
      mintOperations: {
        getPendingOperations: mock(async () => operations),
      } as unknown as MintOperationService,
    });

    await watcher.start();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe.mock.calls[0]?.[2]).toEqual(new Set([quoteId]));

    await watcher.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(subscribe.mock.calls.length);
  });
});

describe('Mint Operation Watcher polling', () => {
  const mintUrl = 'https://mint.test';
  const pubkey = '02'.padEnd(66, '1');
  let watcher: MintOperationWatcherService;
  let subscriptions: SubscriptionManager;

  function snapshot(quote: string, key?: string) {
    return cashuNormalizedBolt11Fixture({
      quote,
      request: `lnbc1${quote}`,
      amount: Amount.from(10),
      unit: 'sat',
      expiry: null,
      state: 'PAID',
      pubkey: key,
    });
  }

  async function setup({ batch = true, intervalMs = 60_000 } = {}) {
    const repo = new MemoryRepositories();
    await repo.mintRepository.addNewMint({
      mintUrl,
      name: 'Test Mint',
      trusted: true,
      createdAt: 1,
      updatedAt: Math.floor(Date.now() / 1000),
      mintInfo: {
        ...testMintInfo,
        nuts: {
          ...testMintInfo.nuts,
          ...(batch
            ? { '29': { methods: ['bolt11', 'bolt12', 'onchain'], max_batch_size: 10 } }
            : {}),
        },
      },
    });
    const seedQuote = async (id: string, key?: string) => {
      const quote = mintQuoteFromBolt11Fixture(mintUrl, {
        ...snapshot(id, key),
        state: 'UNPAID',
        amount_paid: Amount.zero(),
      });
      await repo.mintQuoteRepository.upsertMintQuote(quote);
      // The repository assigns updatedAt on write. Compare against the persisted quote.
      return repo.mintQuoteRepository.getMintQuoteById(quote);
    };
    const eventBus = new EventBus<CoreEvents>();
    const mintService = createMintServiceForMetadata(repo, undefined, eventBus);
    const single = mock(async (_url: string, _method: string, id: string) => snapshot(id));
    const checkBatch = mock(
      async (_url: string, _method: string, ids: string[]): Promise<unknown[]> =>
        ids.map((id) => snapshot(id)),
    );
    const mintAdapter = Object.assign(new MintAdapter(new MintRequestProvider()), {
      checkMintQuote: single,
      checkMintQuoteBatch: checkBatch,
    });
    const quoteLifecycle = new QuoteLifecycle({
      mintHandlerProvider: new MintHandlerProvider({
        bolt11: new MintBolt11Handler({} as KeyRingService),
      }),
      meltHandlerProvider: new MeltHandlerProvider(),
      mintQuoteRepository: repo.mintQuoteRepository,
      meltQuoteRepository: repo.meltQuoteRepository,
      proofRepository: repo.proofRepository,
      withMintQuoteTransaction: (fn) => repo.withTransaction((tx) => fn(tx.mintQuoteRepository)),
      walletService: {} as WalletService,
      mintService,
      mintAdapter,
      eventBus,
    });
    subscriptions = new SubscriptionManager({
      mintAdapter,
      mintQuoteBatchCapabilities: mintService,
      options: { fastPollingIntervalMs: intervalMs },
    });
    watcher = new MintOperationWatcherService(
      subscriptions,
      mintService,
      {} as MintOperationService,
      quoteLifecycle,
      eventBus,
      undefined,
      { watchExistingPendingOnStart: false },
    );
    const updates: MintQuote[] = [];
    const storedAtUpdate: Promise<MintQuote | null>[] = [];
    eventBus.on('mint-quote:updated', ({ quote }) => {
      updates.push(quote);
      storedAtUpdate.push(repo.mintQuoteRepository.getMintQuoteById(quote));
    });
    return { repo, seedQuote, quoteLifecycle, checkBatch, single, updates, storedAtUpdate };
  }

  afterEach(async () => {
    await watcher.stop();
    subscriptions.dispose();
  });

  it.each([
    [true, undefined, ''],
    [false, undefined, ''],
    [true, '', undefined],
    [false, '', undefined],
    [true, pubkey, pubkey],
    [false, pubkey, pubkey],
  ] as const)(
    'commits paid quotes before publishing (batch %j, local key %j, remote key %j)',
    async (batch, local, remote) => {
      const { seedQuote, checkBatch, single, updates, storedAtUpdate } = await setup({ batch });
      await seedQuote('a', local);
      const paid = snapshot('a', remote);
      checkBatch.mockResolvedValueOnce([paid]);
      single.mockResolvedValueOnce(paid);
      await watcher.start();
      await waitFor(() => updates.length === 1);

      expect(updates[0]).toMatchObject({
        quoteId: 'a',
        state: 'PAID',
        amountPaid: Amount.from(10),
        amountIssued: Amount.zero(),
      });
      expect(await Promise.all(storedAtUpdate)).toEqual(updates);
      expect(checkBatch).toHaveBeenCalledTimes(batch ? 1 : 0);
      expect(single).toHaveBeenCalledTimes(batch ? 0 : 1);
    },
  );

  it.each(['bolt11', 'bolt12', 'onchain'] as const)(
    'updates only locked %s quotes with a matching public key',
    async (method) => {
      const { repo, checkBatch, updates } = await setup();
      const keys = {
        missing: undefined,
        empty: '',
        mismatched: '03'.padEnd(66, '2'),
        matching: pubkey,
      };
      const responses = [];
      for (const [id, remoteKey] of Object.entries(keys)) {
        const base = {
          quote: id,
          request: `request-${id}`,
          unit: 'sat',
          expiry: 1,
          pubkey,
          amount_paid: Amount.zero(),
          amount_issued: Amount.zero(),
        };
        const quote =
          method === 'bolt11'
            ? mintQuoteFromBolt11Fixture(mintUrl, { ...base, amount: Amount.from(10) })
            : method === 'bolt12'
              ? mintQuoteFromBolt12Fixture(mintUrl, base)
              : mintQuoteFromOnchainFixture(mintUrl, base);
        await repo.mintQuoteRepository.upsertMintQuote(quote);
        responses.push({
          ...mintQuoteToMethodSnapshot(quote),
          pubkey: remoteKey,
          amount_paid: Amount.from(10),
          updated_at: 20,
        });
      }
      checkBatch.mockResolvedValueOnce(responses);

      await watcher.start();
      await waitFor(() => updates.some((quote) => quote.quoteId === 'matching'));
      await watcher.stop();
      expect(checkBatch).toHaveBeenCalledWith(mintUrl, method, Object.keys(keys));
      expect(updates).toMatchObject([
        { quoteId: 'matching', pubkey, amountPaid: Amount.from(10), remoteUpdatedAt: 20 },
      ]);
      for (const id of ['missing', 'empty', 'mismatched']) {
        expect(await repo.mintQuoteRepository.getMintQuote(mintUrl, method, id)).toMatchObject({
          pubkey,
          amountPaid: Amount.zero(),
          remoteUpdatedAt: null,
        });
      }
    },
  );

  it('commits each watched quote from one reordered NUT-29 response', async () => {
    const { seedQuote, checkBatch, single, updates, storedAtUpdate } = await setup();
    await seedQuote('a');
    await seedQuote('b', pubkey);
    checkBatch.mockResolvedValueOnce([snapshot('b', pubkey), snapshot('a')]);
    await watcher.start();
    await waitFor(() => updates.length === 2);

    expect(checkBatch.mock.calls).toEqual([[mintUrl, 'bolt11', ['a', 'b']]]);
    expect(single).not.toHaveBeenCalled();
    expect(updates.map((q) => q.quoteId).sort()).toEqual(['a', 'b']);
    expect(await Promise.all(storedAtUpdate)).toEqual(updates);
  });

  it('completes an explicit check while a watcher batch is in flight', async () => {
    const { seedQuote, quoteLifecycle, checkBatch, single, updates } = await setup();
    await seedQuote('a');
    await seedQuote('b');
    const release = deferred();
    checkBatch.mockImplementationOnce(async () => {
      await release.promise;
      return [snapshot('a'), snapshot('b')];
    });
    await watcher.start();
    await waitFor(() => checkBatch.mock.calls.length === 1);
    try {
      await seedQuote('explicit');
      const refreshed = await quoteLifecycle.refreshMintQuote(mintUrl, 'bolt11', 'explicit');
      expect(refreshed).toMatchObject({ quoteId: 'explicit', state: 'PAID' });
      expect(single.mock.calls).toEqual([[mintUrl, 'bolt11', 'explicit']]);
      expect(checkBatch.mock.calls).toEqual([[mintUrl, 'bolt11', ['a', 'b']]]);
      expect(updates.map((q) => q.quoteId)).toEqual(['explicit']);
    } finally {
      release.resolve();
    }
    await waitFor(() => updates.length === 3);
  });

  it.each([
    ['conflicting identity', { request: 'different-request' }],
    ['over-issued accounting', { amount_issued: Amount.from(11) }],
    ['a failed local transaction', null],
  ] as const)(
    'retries the affected quote in the next NUT-29 batch after %s',
    async (_reason, overrides) => {
      const { repo, seedQuote, quoteLifecycle, checkBatch, single, updates } = await setup({
        intervalMs: 5,
      });
      const original = await seedQuote('a');
      expect(original).not.toBeNull();
      await seedQuote('b');
      if (!overrides) {
        spyOn(repo, 'withTransaction').mockRejectedValueOnce(new Error('storage unavailable'));
      }
      const release = deferred();
      checkBatch
        .mockResolvedValueOnce([{ ...snapshot('a'), ...overrides }, snapshot('b')])
        .mockImplementationOnce(async () => {
          await release.promise;
          return [snapshot('a'), snapshot('b')];
        });
      await watcher.start();
      try {
        await waitFor(() => checkBatch.mock.calls.length === 2 && updates.length >= 1);
        expect(updates.map((q) => q.quoteId)).toEqual(['b']);
        expect(await quoteLifecycle.getMintQuote(mintUrl, 'bolt11', 'a')).toEqual(original);
        expect(checkBatch.mock.calls[1]).toEqual([mintUrl, 'bolt11', ['a', 'b']]);
        expect(single).not.toHaveBeenCalled();
      } finally {
        release.resolve();
      }
      await waitFor(() => updates.length === 2);
      expect(updates[1]).toMatchObject({ quoteId: 'a', state: 'PAID' });
    },
  );
});
