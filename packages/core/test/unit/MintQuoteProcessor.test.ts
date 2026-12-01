import { Amount } from '@cashu/cashu-ts';
import { describe, it, beforeEach, afterEach, expect } from 'bun:test';
import { MintOperationProcessor } from '../../services/watchers/MintOperationProcessor';
import { EventBus } from '../../events/EventBus';
import type { CoreEvents } from '../../events/types';
import type { MintOperationService } from '../../operations/mint/MintOperationService';
import type { QuoteLifecycle } from '../../quotes/QuoteLifecycle';
import type { MintService } from '../../services/MintService';

describe('MintOperationProcessor', () => {
  let bus: EventBus<CoreEvents>;
  let processor: MintOperationProcessor;
  let mockMintOperationService: MintOperationService;
  let mockQuoteLifecycle: QuoteLifecycle;
  let mockMintService: Pick<MintService, 'isTrustedMint'>;
  let untrustedMints: Set<string>;
  let claimCalls: Array<{ mintUrl: string; method: string; quoteId: string }>;
  let startupClaimCalls: number;

  const TEST_PROCESS_INTERVAL = 50;

  const makeBolt11Quote = (quoteId: string, paid: boolean) => ({
    mintUrl: 'https://mint.test',
    method: 'bolt11' as const,
    quoteId,
    quote: quoteId,
    request: 'lnbc1test',
    amount: Amount.from(10),
    unit: 'sat',
    expiry: null,
    // Deliberately contradictory: processor decisions must use canonical accounting.
    state: paid ? ('UNPAID' as const) : ('PAID' as const),
    reusable: false as const,
    amountPaid: paid ? Amount.from(10) : Amount.zero(),
    amountIssued: Amount.zero(),
    remoteUpdatedAt: null,
    quoteData: { amount: Amount.from(10) },
    createdAt: 0,
    updatedAt: 0,
  });

  beforeEach(() => {
    bus = new EventBus<CoreEvents>();
    claimCalls = [];
    startupClaimCalls = 0;
    untrustedMints = new Set();
    mockMintService = {
      isTrustedMint: async (mintUrl: string) => !untrustedMints.has(mintUrl),
    };

    mockMintOperationService = {
      canResolve: async () => true,
      async getOperationsForQuote(_mintUrl: string, _method: string, quoteId: string) {
        return [
          {
            id: quoteId.replace('quote', 'mint-op'),
            state: 'pending',
            mintUrl: 'https://mint.test',
            method: 'bolt11',
          },
        ];
      },
      async claimMintQuote(mintUrl: string, method: string, quoteId: string) {
        claimCalls.push({ mintUrl, method, quoteId });
        return [];
      },
      async getMintQuoteClaimability() {
        return { status: 'claimable' };
      },
      async getPendingOperations() {
        return [];
      },
    } as unknown as MintOperationService;

    mockQuoteLifecycle = {
      async getPendingMintQuotes() {
        startupClaimCalls++;
        return [];
      },
      async getMintQuote() {
        return makeBolt11Quote('quote-2', true);
      },
    } as unknown as QuoteLifecycle;

    processor = new MintOperationProcessor(
      mockMintOperationService,
      mockQuoteLifecycle,
      mockMintService,
      bus,
      undefined,
      {
        processIntervalMs: TEST_PROCESS_INTERVAL,
        batchMintQuotes: false,
      },
    );
  });

  afterEach(async () => {
    if (processor.isRunning()) {
      await processor.stop();
    }
  });

  it('starts and stops correctly', async () => {
    expect(processor.isRunning()).toBe(false);

    await processor.start();
    expect(processor.isRunning()).toBe(true);

    await processor.stop();
    expect(processor.isRunning()).toBe(false);
  });

  it('claims accounting-ready BOLT11 quotes from mint-quote:updated', async () => {
    await processor.start();

    await bus.emit('mint-quote:updated', {
      mintUrl: 'https://mint.test',
      method: 'bolt11',
      quoteId: 'quote-1',
      quote: makeBolt11Quote('quote-1', true),
    });

    await processor.waitForCompletion();

    expect(claimCalls).toEqual([
      { mintUrl: 'https://mint.test', method: 'bolt11', quoteId: 'quote-1' },
    ]);
  });

  it('advances complete BOLT11 quotes from mint-quote:updated', async () => {
    mockMintOperationService = {
      ...mockMintOperationService,
      async getMintQuoteClaimability() {
        return { status: 'complete' };
      },
    } as unknown as MintOperationService;
    processor = new MintOperationProcessor(
      mockMintOperationService,
      mockQuoteLifecycle,
      mockMintService,
      bus,
      undefined,
      {
        processIntervalMs: TEST_PROCESS_INTERVAL,
        batchMintQuotes: false,
      },
    );
    await processor.start();

    await bus.emit('mint-quote:updated', {
      mintUrl: 'https://mint.test',
      method: 'bolt11',
      quoteId: 'complete-quote',
      quote: {
        mintUrl: 'https://mint.test',
        method: 'bolt11',
        quoteId: 'complete-quote',
      } as any,
    });

    await processor.waitForCompletion();

    expect(claimCalls).toEqual([
      { mintUrl: 'https://mint.test', method: 'bolt11', quoteId: 'complete-quote' },
    ]);
  });

  it('delegates sibling selection to one common quote claim', async () => {
    mockMintOperationService = {
      canResolve: async () => true,
      async getMintQuoteClaimability() {
        return { status: 'claimable' };
      },
      async claimMintQuote(mintUrl: string, method: string, quoteId: string) {
        claimCalls.push({ mintUrl, method, quoteId });
        return [];
      },
      async claimPendingMintQuotes() {
        return [];
      },
    } as unknown as MintOperationService;

    processor = new MintOperationProcessor(
      mockMintOperationService,
      mockQuoteLifecycle,
      mockMintService,
      bus,
      undefined,
      {
        processIntervalMs: TEST_PROCESS_INTERVAL,
        batchMintQuotes: false,
      },
    );

    await processor.start();

    await bus.emit('mint-quote:updated', {
      mintUrl: 'https://mint.test',
      method: 'bolt11',
      quoteId: 'shared-quote',
      quote: makeBolt11Quote('shared-quote', true),
    });

    await processor.waitForCompletion();

    expect(claimCalls).toEqual([
      { mintUrl: 'https://mint.test', method: 'bolt11', quoteId: 'shared-quote' },
    ]);
  });

  it('claims onchain balance quotes with locally claimable value from mint-quote:updated', async () => {
    await processor.start();

    await bus.emit('mint-quote:updated', {
      mintUrl: 'https://mint.test',
      method: 'onchain',
      quoteId: 'onchain-quote-1',
      quote: {
        mintUrl: 'https://mint.test',
        method: 'onchain',
        quoteId: 'onchain-quote-1',
        quote: 'onchain-quote-1',
        request: 'bc1qtest',
        unit: 'sat',
        expiry: null,
        reusable: true,
        quoteData: {
          pubkey: '02'.padEnd(66, '1'),
          amountPaid: 10,
          amountIssued: 0,
        },
      } as any,
    });

    await processor.waitForCompletion();

    expect(claimCalls).toEqual([
      { mintUrl: 'https://mint.test', method: 'onchain', quoteId: 'onchain-quote-1' },
    ]);
  });

  it('skips onchain balance quotes with no locally claimable value', async () => {
    mockMintOperationService = {
      ...mockMintOperationService,
      async getMintQuoteClaimability() {
        return { status: 'waiting' };
      },
    } as unknown as MintOperationService;
    processor = new MintOperationProcessor(
      mockMintOperationService,
      mockQuoteLifecycle,
      mockMintService,
      bus,
      undefined,
      {
        processIntervalMs: TEST_PROCESS_INTERVAL,
        batchMintQuotes: false,
      },
    );

    await processor.start();
    await bus.emit('mint-quote:updated', {
      mintUrl: 'https://mint.test',
      method: 'onchain',
      quoteId: 'onchain-quote-empty',
      quote: { method: 'onchain', quoteId: 'onchain-quote-empty' } as any,
    });
    await processor.waitForCompletion();

    expect(claimCalls).toEqual([]);
  });

  it('logs and skips onchain balance quotes when claimability assessment fails', async () => {
    mockMintOperationService = {
      ...mockMintOperationService,
      async getMintQuoteClaimability() {
        throw new Error('claimability check failed');
      },
    } as unknown as MintOperationService;
    processor = new MintOperationProcessor(
      mockMintOperationService,
      mockQuoteLifecycle,
      mockMintService,
      bus,
      undefined,
      {
        processIntervalMs: TEST_PROCESS_INTERVAL,
        batchMintQuotes: false,
      },
    );

    await processor.start();
    await bus.emit('mint-quote:updated', {
      mintUrl: 'https://mint.test',
      method: 'onchain',
      quoteId: 'onchain-quote-error',
      quote: { method: 'onchain', quoteId: 'onchain-quote-error' } as any,
    });
    await processor.waitForCompletion();

    expect(claimCalls).toEqual([]);
  });

  it('discovers pending mint quotes on startup', async () => {
    await processor.start();
    await processor.waitForCompletion();

    expect(startupClaimCalls).toBe(1);
  });

  it('claims startup discoveries only for trusted mints', async () => {
    const untrustedMint = 'https://untrusted.test';
    untrustedMints.add(untrustedMint);
    mockQuoteLifecycle.getPendingMintQuotes = async () => [
      makeBolt11Quote('trusted-quote', true),
      { ...makeBolt11Quote('untrusted-quote', true), mintUrl: untrustedMint },
    ];
    mockMintOperationService.getPendingOperations = async () =>
      [
        { mintUrl: untrustedMint, method: 'bolt11', quoteId: 'untrusted-op-quote' },
      ] as unknown as Awaited<ReturnType<MintOperationService['getPendingOperations']>>;

    await processor.start();
    await processor.waitForCompletion();

    expect(claimCalls).toEqual([
      { mintUrl: 'https://mint.test', method: 'bolt11', quoteId: 'trusted-quote' },
    ]);
  });

  it('does not start claims after a startup discovery finishes during stop', async () => {
    let releaseDiscovery!: (quotes: ReturnType<typeof makeBolt11Quote>[]) => void;
    mockQuoteLifecycle.getPendingMintQuotes = () =>
      new Promise((resolve) => {
        releaseDiscovery = resolve;
      });
    await processor.start();
    const stopped = processor.stop();
    releaseDiscovery([makeBolt11Quote('late-startup', true)]);
    await stopped;
    expect(claimCalls).toEqual([]);
  });

  it('can disable automatic mint quote claiming', async () => {
    processor = new MintOperationProcessor(
      mockMintOperationService,
      mockQuoteLifecycle,
      mockMintService,
      bus,
      undefined,
      {
        processIntervalMs: TEST_PROCESS_INTERVAL,
        batchMintQuotes: false,
        autoClaimMintQuotes: false,
      },
    );

    await processor.start();
    await bus.emit('mint-quote:updated', {
      mintUrl: 'https://mint.test',
      method: 'onchain',
      quoteId: 'onchain-quote-disabled',
      quote: {
        mintUrl: 'https://mint.test',
        method: 'onchain',
        quoteId: 'onchain-quote-disabled',
        quote: 'onchain-quote-disabled',
        request: 'bc1qtest',
        unit: 'sat',
        expiry: null,
        reusable: true,
        quoteData: {
          pubkey: '02'.padEnd(66, '1'),
          amountPaid: 10,
          amountIssued: 0,
        },
      } as any,
    });
    await processor.waitForCompletion();

    expect(startupClaimCalls).toBe(0);
    expect(claimCalls).toEqual([]);
  });

  it('claims an accounting-ready quote from mint-op:pending', async () => {
    await processor.start();

    await bus.emit('mint-op:pending', {
      mintUrl: 'https://mint.test',
      operationId: 'mint-op-2',
      operation: {
        id: 'mint-op-2',
        state: 'pending',
        mintUrl: 'https://mint.test',
        method: 'bolt11',
        quoteId: 'quote-2',
      } as any,
    });

    await processor.waitForCompletion();

    expect(claimCalls).toEqual([
      { mintUrl: 'https://mint.test', method: 'bolt11', quoteId: 'quote-2' },
    ]);
  });

  it('skips quote updates with no locally claimable value', async () => {
    mockMintOperationService = {
      ...mockMintOperationService,
      async getMintQuoteClaimability() {
        return { status: 'waiting' };
      },
    } as unknown as MintOperationService;
    processor = new MintOperationProcessor(
      mockMintOperationService,
      mockQuoteLifecycle,
      mockMintService,
      bus,
      undefined,
      {
        processIntervalMs: TEST_PROCESS_INTERVAL,
        batchMintQuotes: false,
      },
    );
    await processor.start();

    await bus.emit('mint-quote:updated', {
      mintUrl: 'https://mint.test',
      method: 'bolt11',
      quoteId: 'quote-4',
      quote: makeBolt11Quote('quote-4', false),
    });

    await processor.waitForCompletion();

    expect(claimCalls).toEqual([]);
  });

  it('coalesces quote updates during an active assessment into one follow-up claim', async () => {
    let releaseAssessment!: () => void;
    const assessmentGate = new Promise<void>((resolve) => {
      releaseAssessment = resolve;
    });
    let assessmentCalls = 0;
    mockMintOperationService = {
      ...mockMintOperationService,
      async getMintQuoteClaimability() {
        assessmentCalls++;
        if (assessmentCalls === 1) {
          await assessmentGate;
          return { status: 'waiting' };
        }
        return { status: 'claimable' };
      },
    } as unknown as MintOperationService;
    processor = new MintOperationProcessor(
      mockMintOperationService,
      mockQuoteLifecycle,
      mockMintService,
      bus,
      undefined,
      {
        processIntervalMs: TEST_PROCESS_INTERVAL,
        batchMintQuotes: false,
      },
    );
    await processor.start();

    for (let i = 0; i < 3; i++) {
      await bus.emit('mint-quote:updated', {
        mintUrl: 'https://mint.test',
        method: 'bolt11',
        quoteId: 'quote-5',
        quote: makeBolt11Quote('quote-5', true),
      });
    }

    releaseAssessment();
    await processor.waitForCompletion();

    expect(assessmentCalls).toBe(2);
    expect(claimCalls).toEqual([
      { mintUrl: 'https://mint.test', method: 'bolt11', quoteId: 'quote-5' },
    ]);
  });
});
