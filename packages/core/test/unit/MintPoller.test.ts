import { Amount, NetworkError, type MintQuoteBolt11Response } from '@cashu/cashu-ts';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintPoller } from '../../infra/MintPoller.ts';
import { MintQuoteBatchPoller } from '../../infra/MintQuoteBatchPoller.ts';
import { NullLogger } from '../../logging/NullLogger.ts';
import type { MintMethod } from '../../operations/mint/MintMethodHandler.ts';
import { cashuNormalizedBolt11Fixture } from '../normalizedMintQuoteFixtures.ts';
import { waitFor } from '../waitFor.ts';

const mintUrl = 'https://mint.example.com';

function paidQuote(quote: string) {
  return cashuNormalizedBolt11Fixture({
    quote,
    request: `lnbc1${quote}`,
    amount: Amount.from(10),
    unit: 'sat',
    expiry: null,
    state: 'PAID',
  });
}

const createMockMintAdapter = (): MintAdapter =>
  ({
    checkMintQuote: mock(() => Promise.resolve({})),
    checkMeltQuote: mock(() => Promise.resolve({})),
    checkMeltQuoteBolt12: mock(() => Promise.resolve({})),
    checkMeltQuoteOnchain: mock(() => Promise.resolve({})),
    checkProofStates: mock(() => Promise.resolve([])),
  }) as unknown as MintAdapter;

describe('MintPoller scheduler wake-ups', () => {
  type Timer = ReturnType<typeof setTimeout>;
  let now: number;
  let nextTimerId: number;
  let timers: Map<Timer, { callback: () => void; delay: number }>;
  let restoreClock: () => void;
  let poller: MintPoller;
  const check = mock(async (_url: string, _method: MintMethod, id: string) => paidQuote(id));
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  beforeEach(() => {
    now = 1000;
    nextTimerId = 0;
    timers = new Map();
    const dateSpy = spyOn(Date, 'now').mockImplementation(() => now);
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay = 0,
    ) => {
      const id = ++nextTimerId as unknown as Timer;
      timers.set(id, { callback, delay });
      return id;
    }) as typeof setTimeout);
    const clearSpy = spyOn(globalThis, 'clearTimeout').mockImplementation((id) => {
      timers.delete(id as Timer);
    });
    restoreClock = () => {
      dateSpy.mockRestore();
      timeoutSpy.mockRestore();
      clearSpy.mockRestore();
    };
    check.mockClear();
    poller = new MintPoller(
      mintUrl,
      Object.assign(createMockMintAdapter(), { checkMintQuote: check }),
      { onObservation: () => {} },
      { intervalMs: 20 },
      new NullLogger(),
    );
  });

  afterEach(() => {
    poller.close();
    restoreClock();
  });

  function fireNextTimer(at: number): void {
    expect(timers.size).toBe(1);
    const [id, timer] = timers.entries().next().value!;
    timers.delete(id);
    now = at;
    timer.callback();
  }

  it('requeues failed melt and mint polls at cadence and honors unsubscribe', async () => {
    const adapter = createMockMintAdapter();
    const checkMelt = mock(async () => {
      throw new Error('offline');
    });
    const checkMint = mock(async () => {
      throw new Error('offline');
    });
    adapter.checkMeltQuote = checkMelt as MintAdapter['checkMeltQuote'];
    adapter.checkMintQuote = checkMint as MintAdapter['checkMintQuote'];
    poller.close();
    poller = new MintPoller(
      mintUrl,
      adapter,
      { onObservation: () => {} },
      { intervalMs: 20 },
      new NullLogger(),
    );

    poller.addSubscription('melt', 'bolt11_melt_quote', ['melt-q']);
    poller.addSubscription('mint', 'bolt11_mint_quote', ['mint-q']);
    await settle();
    expect(checkMelt).toHaveBeenCalledTimes(1);
    expect(checkMint).toHaveBeenCalledTimes(0);

    fireNextTimer(1020);
    await settle();
    expect(checkMint).toHaveBeenCalledTimes(1);

    fireNextTimer(1040);
    await settle();
    expect(checkMelt).toHaveBeenCalledTimes(2);

    poller.removeSubscription('melt');
    poller.removeSubscription('mint');
    poller.ensure();
    await settle();
    expect(timers.size).toBe(0);
  });

  it('re-arms an early timer without polling before the deadline', async () => {
    poller.addSubscription('sub', 'bolt11_mint_quote', ['quote']);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    expect([...timers.values()].map(({ delay }) => delay)).toEqual([20]);

    fireNextTimer(1019);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    expect([...timers.values()].map(({ delay }) => delay)).toEqual([1]);

    fireNextTimer(1020);
    await settle();
    expect(check).toHaveBeenCalledTimes(2);
    expect([...timers.values()].map(({ delay }) => delay)).toEqual([20]);
  });

  it('keeps one wake-up across new interests and repeated ensure calls', async () => {
    poller.addSubscription('first', 'bolt11_mint_quote', ['quote-a']);
    await settle();
    now = 1010;
    poller.addSubscription('second', 'bolt11_mint_quote', ['quote-b']);
    poller.ensure();
    poller.ensure();
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(1);

    fireNextTimer(1020);
    await settle();
    expect(check).toHaveBeenCalledTimes(2);
    expect(timers.size).toBe(1);
  });

  it('replaces stale timers while preserving the remaining deadline', async () => {
    poller.addSubscription('sub', 'bolt11_mint_quote', ['quote']);
    await settle();
    const staleCallback = [...timers.values()][0]!.callback;
    expect(timers.size).toBe(1);

    now = 1010;
    poller.ensure();
    staleCallback();
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    expect([...timers.values()].map(({ delay }) => delay)).toEqual([10]);

    fireNextTimer(1020);
    await settle();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('clamps an armed slow timer when dropping to a faster interval on WS failure', async () => {
    poller.setInterval(100);
    poller.addSubscription('sub', 'bolt11_mint_quote', ['quote']);
    await settle();
    expect([...timers.values()].map(({ delay }) => delay)).toEqual([100]);

    now = 1010;
    poller.setInterval(20, { clampDeadline: true });
    expect([...timers.values()].map(({ delay }) => delay)).toEqual([20]);

    fireNextTimer(1030);
    await settle();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('prevents an in-flight completion from scheduling another turn after close', async () => {
    let finish!: () => void;
    check.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return paidQuote('quote');
    });
    poller.addSubscription('sub', 'bolt11_mint_quote', ['quote']);
    await settle();
    poller.close();
    finish();
    await settle();
    expect(timers.size).toBe(0);
  });
});

describe('MintPoller mint quote batching & proof state batching', () => {
  function createBatchPoller(
    getLimit: () => Promise<number>,
    checkBatch: (ids: string[]) => Promise<MintQuoteBolt11Response[]>,
    onObservation: (subId: string, payload: unknown) => void = () => {},
  ) {
    const adapter = Object.assign(createMockMintAdapter(), {
      checkMintQuoteBatch: (_url: string, _method: MintMethod, ids: string[]) => checkBatch(ids),
    });
    const batchPoller = new MintQuoteBatchPoller(adapter, {
      getNut29MintQuoteCheckLimit: getLimit,
      supportsNut29MintQuoteCheck: async () => true,
    });
    return new MintPoller(
      mintUrl,
      adapter,
      { onObservation },
      { intervalMs: 1 },
      undefined,
      batchPoller,
    );
  }

  it.each(['bolt11', 'bolt12', 'onchain'] as const)(
    'batches advertised %s interests up to the limit and caps at 100',
    async (method) => {
      const checkBatch = mock(async (_ids: string[]) => {
        poller.close();
        return [];
      });
      const poller = createBatchPoller(async () => 200, checkBatch);
      const quoteIds = Array.from({ length: 101 }, (_, idx) => `quote-${idx}`);
      poller.addSubscription('batch', `${method}_mint_quote`, quoteIds);
      await waitFor(() => checkBatch.mock.calls.length === 1);
      expect(checkBatch).toHaveBeenCalledWith(quoteIds.slice(0, 100));
    },
  );

  it('rotates requeued interests fairly and recovers when polling-limit resolution fails', async () => {
    const calls: string[][] = [];
    const getLimit = mock(async () => 2).mockRejectedValueOnce(new Error('metadata offline'));
    const poller = createBatchPoller(getLimit, async (ids) => {
      calls.push(ids);
      if (calls.length === 3) poller.close();
      throw new NetworkError('offline');
    });
    poller.addSubscription('fair', 'bolt11_mint_quote', ['quote-a', 'quote-b', 'quote-c']);
    await waitFor(() => calls.length === 3);

    expect(calls).toEqual([
      ['quote-b', 'quote-c'],
      ['quote-a', 'quote-b'],
      ['quote-c', 'quote-a'],
    ]);
  });

  it('retires an in-flight subscription and delivers only the active sibling snapshot', async () => {
    const calls: string[][] = [];
    const observed = mock((_subId: string, _payload: unknown) => {});
    const firstCheck = Promise.withResolvers<void>();
    const poller = createBatchPoller(
      async () => 2,
      async (ids) => {
        calls.push(ids);
        if (calls.length === 1) await firstCheck.promise;
        else poller.close();
        return ids.map(paidQuote);
      },
      observed,
    );

    poller.addSubscription('removed-sub', 'bolt11_mint_quote', ['quote-a']);
    poller.addSubscription('sibling-sub', 'bolt11_mint_quote', ['quote-b']);
    await waitFor(() => calls.length === 1);

    poller.removeSubscription('removed-sub');
    firstCheck.resolve();
    await waitFor(() => calls.length === 2);

    expect(calls).toEqual([['quote-a', 'quote-b'], ['quote-b']]);
    expect(observed.mock.calls).toEqual([['sibling-sub', paidQuote('quote-b')]]);
  });

  it('caps proof state batches at 100 unique Ys and stops polling individually removed Ys', async () => {
    const adapter = createMockMintAdapter();
    const checkedBatches: string[][] = [];
    adapter.checkProofStates = mock(async (_mintUrl: string, ys: string[]) => {
      checkedBatches.push([...ys]);
      return ys.map((Y) => ({ Y, state: 'UNSPENT' }));
    }) as unknown as MintAdapter['checkProofStates'];

    const poller = new MintPoller(
      mintUrl,
      adapter,
      { onObservation: () => {} },
      { intervalMs: 1 },
      new NullLogger(),
    );
    const ys = Array.from({ length: 105 }, (_, i) => `y-${i}`);
    poller.addSubscription('proof-sub', 'proof_state', ys);
    await waitFor(() => checkedBatches.length >= 1);
    expect(checkedBatches[0]).toHaveLength(100);
    expect(new Set(checkedBatches[0]).size).toBe(100);

    poller.removeFilter('proof-sub', 'y-100');
    await waitFor(() => checkedBatches.length >= 2);
    expect(checkedBatches[1]).not.toContain('y-100');
    poller.close();
  });
});
