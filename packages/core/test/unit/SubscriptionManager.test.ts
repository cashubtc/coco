import { Amount, JSONInt } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { EventBus } from '../../events/EventBus.ts';
import type { CoreEvents } from '../../events/types.ts';
import type { MintAdapter } from '../../infra/MintAdapter.ts';
import type { WebSocketEvent, WebSocketLike } from '../../infra/MintWsClient.ts';
import { SubscriptionManager } from '../../infra/SubscriptionManager.ts';
import type { WsRequest } from '../../infra/SubscriptionProtocol.ts';
import { NullLogger, type Logger } from '../../logging/index.ts';
import type { MintMethodQuoteSnapshot } from '../../operations/mint/MintMethodHandler.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { testMintInfo } from '../fixtures/MintMetadata.ts';
import { createMintServiceForMetadata } from '../fixtures/MintMetadataRefresh.ts';
import { cashuNormalizedBolt11Fixture } from '../normalizedMintQuoteFixtures.ts';
import { waitFor } from '../waitFor.ts';

function assertMintQuoteSnapshotsAreReadonly(manager: SubscriptionManager): void {
  void manager.subscribe('https://mint.test', 'bolt11_mint_quote', ['a'], (quote) => {
    // @ts-expect-error All subscribers share a frozen quote.
    quote.amount_issued = quote.amount_paid;
  });
  void manager.subscribeBatch<MintMethodQuoteSnapshot<'bolt12'>>(
    'https://mint.test',
    'bolt12_mint_quote',
    ['a', 'b'],
    (quote) => {
      // @ts-expect-error Explicit snapshot types have the same read-only contract.
      quote.request = '[redacted]';
    },
  );
}

class ControlledSocket implements WebSocketLike {
  readonly sent: WsRequest[] = [];
  readonly listeners = new Map<WebSocketEvent, Set<(event: any) => void>>();
  closed = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as WsRequest);
  }

  close(): void {
    this.closed = true;
    this.emit('close', { type: 'close' });
  }

  addEventListener(type: WebSocketEvent, listener: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: WebSocketEvent, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: WebSocketEvent, event: unknown = { type }): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  notify(subId: string, payload: unknown): void {
    this.emit('message', {
      data: JSONInt.stringify({
        jsonrpc: '2.0',
        method: 'subscribe',
        params: { subId, payload },
      }),
    });
  }
}

const createMockMintAdapter = (overrides: Partial<MintAdapter> = {}): MintAdapter =>
  ({
    checkMintQuote: mock(() => new Promise(() => {})),
    checkMeltQuote: mock(() => new Promise(() => {})),
    checkMeltQuoteBolt12: mock(() => new Promise(() => {})),
    checkMeltQuoteOnchain: mock(() => new Promise(() => {})),
    checkProofStates: mock(() => new Promise(() => {})),
    ...overrides,
  }) as unknown as MintAdapter;

describe('SubscriptionManager', () => {
  const mintUrl = 'https://mint.example.com';
  const managers: SubscriptionManager[] = [];

  const track = (manager: SubscriptionManager): SubscriptionManager => {
    managers.push(manager);
    return manager;
  };

  afterEach(() => {
    for (const manager of managers.splice(0)) {
      manager.closeAll();
    }
  });

  it('normalizes mint URLs so variants share one channel and WebSocket', async () => {
    const sockets: ControlledSocket[] = [];
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter(),
        wsFactory: () => {
          const socket = new ControlledSocket();
          sockets.push(socket);
          return socket;
        },
        logger: new NullLogger(),
      }),
    );

    const first = await manager.subscribe('https://MINT.example.com/', 'proof_state', ['y1']);
    const second = await manager.subscribe('https://mint.example.com', 'proof_state', ['y1']);

    expect(second.subId).toBe(first.subId);
    expect(sockets).toHaveLength(1);
    await first.unsubscribe();
    await second.unsubscribe();
    expect(sockets[0]!.closed).toBe(true);
  });

  it('correlates real WebSocket subscribe rejections and acceptances without polling ID collisions', async () => {
    const sockets: ControlledSocket[] = [];
    const info = mock(() => {});
    const error = mock(() => {});
    const logger: Logger = {
      debug: mock(() => {}),
      info,
      warn: mock(() => {}),
      error,
    };
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter(),
        wsFactory: () => {
          const socket = new ControlledSocket();
          sockets.push(socket);
          return socket;
        },
        logger,
      }),
    );

    const rejected = await manager.subscribe(mintUrl, 'onchain_mint_quote', ['quote-1']);
    const accepted = await manager.subscribe(mintUrl, 'bolt11_melt_quote', ['quote-2']);
    const socket = sockets[0]!;
    socket.emit('open');

    const [firstReq, secondReq] = socket.sent;
    socket.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32602, message: 'unsupported kind' },
        id: firstReq!.id,
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        result: { status: 'OK', subId: accepted.subId },
        id: secondReq!.id,
      }),
    });

    expect(error).toHaveBeenCalledWith('Subscribe request rejected', {
      mintUrl,
      id: firstReq!.id,
      subId: rejected.subId,
      code: -32602,
      message: 'unsupported kind',
    });
    expect(info).toHaveBeenCalledWith('Subscribe request accepted', {
      mintUrl,
      id: secondReq!.id,
      subId: accepted.subId,
    });
  });

  it('normalizes raw BOLT11 quote notifications locally with JSONInt precision without refetching', async () => {
    const sockets: ControlledSocket[] = [];
    const checkMintQuote = mock(() => new Promise(() => {}));
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter({
          checkMintQuote: checkMintQuote as MintAdapter['checkMintQuote'],
        }),
        wsFactory: () => {
          const socket = new ControlledSocket();
          sockets.push(socket);
          return socket;
        },
        logger: new NullLogger(),
      }),
    );

    const received: unknown[] = [];
    const { subId } = await manager.subscribe(mintUrl, 'bolt12_mint_quote', ['quote1'], (p) => {
      received.push(p);
    });
    sockets[0]!.emit('open');
    sockets[0]!.notify(subId, {
      quote: 'quote1',
      request: 'lno1offer',
      amount: null,
      unit: 'sat',
      expiry: null,
      pubkey: '02'.padEnd(66, '1'),
      amount_paid: 9007199254740993n,
      amount_issued: 0,
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: 'bolt12',
      quote: 'quote1',
      amount: null,
      amount_paid: Amount.from(9007199254740993n),
      amount_issued: Amount.zero(),
    });
  });

  it('delivers normalized polling BOLT11 notifications directly without JSON round-trip', async () => {
    const normalized = {
      method: 'bolt11' as const,
      quote: 'quote1',
      request: 'lnbc1test',
      amount: Amount.from(10),
      unit: 'sat',
      expiry: null,
      state: 'PAID' as const,
      amount_paid: Amount.from(10),
      amount_issued: Amount.zero(),
      updated_at: null,
    };
    const checkMintQuote = mock(async () => normalized);
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter({
          checkMintQuote: checkMintQuote as unknown as MintAdapter['checkMintQuote'],
        }),
        logger: new NullLogger(),
      }),
    );

    const received = mock((_payload: unknown) => {});
    const { unsubscribe } = await manager.subscribe(
      mintUrl,
      'bolt11_mint_quote',
      ['quote1'],
      received,
    );

    await waitFor(() => received.mock.calls.length === 1);
    expect(received.mock.calls).toEqual([[normalized]]);
    expect(checkMintQuote).toHaveBeenCalledTimes(1);
    await unsubscribe();
  });

  it('keeps a NUT-29 downgrade across channels until a metadata refresh commits', async () => {
    const snapshot = (quote: string) =>
      cashuNormalizedBolt11Fixture({
        quote,
        request: `lnbc1${quote}`,
        amount: Amount.from(10),
        unit: 'sat',
        expiry: null,
        state: 'PAID',
      });
    const batch = mock(async (_url: string, _method: string, ids: string[]) =>
      ids.map(snapshot),
    ).mockResolvedValueOnce([snapshot('a')]);
    const single = mock(async (_url: string, _method: string, id: string) => snapshot(id));
    const events = new EventBus<CoreEvents>();
    const metadata = {
      mintUrl,
      mintInfo: {
        ...testMintInfo,
        nuts: { ...testMintInfo.nuts, '29': { methods: ['bolt11'], max_batch_size: 2 } },
      },
      keysets: [],
      observedAt: 20,
    };
    const fetchMintMetadata = mock(async () => metadata);
    const service = createMintServiceForMetadata(
      new MemoryRepositories(),
      { fetchMintMetadata },
      events,
    );
    const manager = track(
      new SubscriptionManager({
        mintAdapter: Object.assign(createMockMintAdapter(), {
          checkMintQuoteBatch: batch,
          checkMintQuote: single,
        }),
        mintQuoteBatchCapabilities: service,
      }),
    );
    events.on('mint:metadata-refreshed', ({ mintUrl }) =>
      manager.clearMintQuoteBatchUnavailable(mintUrl),
    );
    const ids = ['a', 'b'];
    const received = mock((_payload: unknown) => {});
    const subscribe = () => manager.subscribe(mintUrl, 'bolt11_mint_quote', ids, received);
    await subscribe();
    // The incomplete batch delivers its valid observation and disables future batches.
    await waitFor(() => received.mock.calls.length === 1);
    expect(received.mock.calls).toEqual([[snapshot('a')]]);
    manager.closeMint(mintUrl);
    // Neither an older observation nor an unforced timestamp tie clears the downgrade.
    fetchMintMetadata.mockResolvedValueOnce({ ...metadata, observedAt: 19 });
    await service.refreshAndCommitIfStale(mintUrl);
    await service.refreshAndCommitIfStale(mintUrl);
    await subscribe();
    await waitFor(() => received.mock.calls.length === 2);
    expect(single).toHaveBeenCalledWith(mintUrl, 'bolt11', 'a');
    manager.closeMint(mintUrl);

    await service.updateMintData(mintUrl + '/');
    await subscribe();
    await waitFor(() => received.mock.calls.length === 4);
    expect(batch.mock.calls).toEqual([
      [mintUrl, 'bolt11', ids],
      [mintUrl, 'bolt11', ids],
    ]);
  });

  it('delivers melt polling updates including PAID change, fee_options, and DLEQ additions', async () => {
    let meltCalls = 0;
    const checkMeltQuote = mock(async () => {
      meltCalls++;
      if (meltCalls === 1) {
        return { quote: 'melt-1', state: 'PAID', expiry: 100, payment_preimage: null };
      }
      return {
        quote: 'melt-1',
        state: 'PAID',
        expiry: 100,
        payment_preimage: 'preimage-1',
        change: [
          {
            id: 'k1',
            amount: Amount.from(1),
            C_: '02'.padEnd(66, 'a'),
            ...(meltCalls >= 3 ? { dleq: { e: 'e1', s: 's1' } } : {}),
          },
        ],
      };
    });
    let onchainCalls = 0;
    const checkMeltQuoteOnchain = mock(async () => {
      onchainCalls++;
      return {
        quote: 'oc-fee',
        request: 'bc1qtest',
        amount: Amount.from(100),
        unit: 'sat',
        expiry: Math.floor(Date.now() / 1000) + 3600,
        state: 'UNPAID',
        fee_options: [
          {
            fee_index: 0,
            fee_reserve: Amount.from(onchainCalls === 1 ? 1 : 2),
            estimated_blocks: 1,
          },
        ],
      };
    });
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter({
          checkMeltQuote: checkMeltQuote as unknown as MintAdapter['checkMeltQuote'],
          checkMeltQuoteOnchain:
            checkMeltQuoteOnchain as unknown as MintAdapter['checkMeltQuoteOnchain'],
        }),
        options: { fastPollingIntervalMs: 5 },
        logger: new NullLogger(),
      }),
    );

    const received: Array<{
      state: string;
      change?: Array<{ dleq?: { e: string; s: string } }>;
    }> = [];
    const sub = await manager.subscribe<{
      state: string;
      change?: Array<{ dleq?: { e: string; s: string } }>;
    }>(mintUrl, 'bolt11_melt_quote', ['melt-1'], (payload) => {
      received.push(payload);
    });

    await waitFor(() => received.length >= 3);
    expect(received[0]!.change).toBeUndefined();
    expect(received[1]!.change?.[0]?.dleq).toBeUndefined();
    expect(received[2]!.change?.[0]?.dleq).toEqual({ e: 'e1', s: 's1' });
    await sub.unsubscribe();

    const reserves: string[] = [];
    const onchainSub = await manager.subscribe<{
      fee_options: Array<{ fee_reserve: Amount }>;
    }>(mintUrl, 'onchain_melt_quote', ['oc-fee'], (payload) => {
      reserves.push(payload.fee_options[0]!.fee_reserve.toString());
    });

    await waitFor(() => reserves.includes('2'));
    expect(reserves[0]).toBe('1');
    expect(reserves).toContain('2');
    await onchainSub.unsubscribe();
  });

  it('supports subscribeBatch filter retirement for proof states on polling and WS replay', async () => {
    const sockets: ControlledSocket[] = [];
    const polledBatches: string[][] = [];
    const checkProofStates = mock(async (_url: string, ys: string[]) => {
      polledBatches.push([...ys]);
      return ys.map((Y) => ({ Y, state: 'UNSPENT' }));
    });
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter({
          checkProofStates: checkProofStates as unknown as MintAdapter['checkProofStates'],
        }),
        wsFactory: () => {
          const socket = new ControlledSocket();
          sockets.push(socket);
          return socket;
        },
        options: { fastPollingIntervalMs: 5, slowPollingIntervalMs: 5 },
        logger: new NullLogger(),
      }),
    );

    const handle = await manager.subscribeBatch(mintUrl, 'proof_state', ['y1', 'y2']);
    sockets[0]!.emit('open');
    await waitFor(() => polledBatches.length >= 1);
    expect(polledBatches[0]).toEqual(['y1', 'y2']);

    await handle.removeFilter('y1');
    const afterRemove = polledBatches.length;
    await waitFor(() => polledBatches.length > afterRemove);
    expect(polledBatches.at(-1)).toEqual(['y2']);

    await manager.ensureSubscriptions();
    sockets[1]!.emit('open');
    expect(sockets[1]!.sent).toEqual([
      expect.objectContaining({
        method: 'subscribe',
        params: { kind: 'proof_state', subId: handle.subId, filters: ['y2'] },
      }),
    ]);

    await handle.removeFilter('y2');
    expect(sockets[1]!.sent.at(-1)?.method).toBe('unsubscribe');
    expect(sockets[1]!.closed).toBe(true);
  });

  it('drops incomplete frames, rejects unsupported kinds, and isolates callback failures', async () => {
    const sockets: ControlledSocket[] = [];
    const callbackError = new Error('callback failed');
    const error = mock(() => {});
    const logger: Logger = {
      debug: mock(() => {}),
      info: mock(() => {}),
      warn: mock(() => {}),
      error,
    };
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter(),
        wsFactory: () => {
          const socket = new ControlledSocket();
          sockets.push(socket);
          return socket;
        },
        logger,
      }),
    );

    await expect(manager.subscribe(mintUrl, 'unsupported_kind' as any, ['q1'])).rejects.toThrow(
      /Unsupported subscription kind/,
    );

    const failing = mock(() => {
      throw callbackError;
    });
    const healthy = mock(() => {});
    const first = await manager.subscribe(mintUrl, 'onchain_mint_quote', ['quote1'], failing);
    const second = await manager.subscribe(mintUrl, 'onchain_mint_quote', ['quote1'], healthy);

    sockets[0]!.notify(first.subId, { quote: 'quote1' });
    sockets[0]!.notify(first.subId, {
      quote: 'quote1',
      request: 'address',
      unit: 'sat',
      expiry: null,
      pubkey: 'pubkey',
      amount_paid: 10,
      amount_issued: 0,
    });
    await Promise.resolve();

    expect(healthy).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('Subscription callback error', {
      mintUrl,
      subId: first.subId,
      err: callbackError,
    });

    await first.unsubscribe();
    await second.unsubscribe();
    expect(sockets[0]!.closed).toBe(true);
  });

  it('drops live WebSocket observations for retired batch filters on proof and melt subscriptions', async () => {
    const sockets: ControlledSocket[] = [];
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter(),
        wsFactory: () => {
          const socket = new ControlledSocket();
          sockets.push(socket);
          return socket;
        },
        logger: new NullLogger(),
      }),
    );

    const proofEvents: Array<{ Y: string; state: string }> = [];
    const meltEvents: Array<{ quote: string; state: string }> = [];
    const proofBatch = await manager.subscribeBatch<{ Y: string; state: string }>(
      mintUrl,
      'proof_state',
      ['y1', 'y2'],
      (payload) => {
        proofEvents.push(payload);
      },
    );
    const meltBatch = await manager.subscribeBatch<{ quote: string; state: string }>(
      mintUrl,
      'bolt11_melt_quote',
      ['q1', 'q2'],
      (payload) => {
        meltEvents.push(payload);
      },
    );
    const socket = sockets[0]!;
    socket.emit('open');

    await proofBatch.removeFilter('y1');
    await meltBatch.removeFilter('q1');

    // Original socket stays subscribed to both filters, but retired filters must be dropped immediately.
    socket.notify(proofBatch.subId, { Y: 'y1', state: 'SPENT' });
    socket.notify(proofBatch.subId, { Y: 'y2', state: 'SPENT' });
    socket.notify(meltBatch.subId, { quote: 'q1', state: 'PAID' });
    socket.notify(meltBatch.subId, { quote: 'q2', state: 'PAID' });

    expect(proofEvents).toEqual([{ Y: 'y2', state: 'SPENT' }]);
    expect(meltEvents).toEqual([{ quote: 'q2', state: 'PAID' }]);

    await proofBatch.unsubscribe();
    await meltBatch.unsubscribe();
  });

  it('continues delivering polling observations after callback failures and to late joiners', async () => {
    const checkProofStates = mock(async (_url: string, ys: string[]) =>
      ys.map((Y) => ({ Y, state: 'SPENT' })),
    );
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter({
          checkProofStates: checkProofStates as unknown as MintAdapter['checkProofStates'],
        }),
        options: { fastPollingIntervalMs: 5 },
        logger: new NullLogger(),
      }),
    );

    const firstReceived: unknown[] = [];
    const first = await manager.subscribe(mintUrl, 'proof_state', ['y1'], (p) => {
      firstReceived.push(p);
    });
    await waitFor(() => firstReceived.length >= 1);

    // Second subscriber joins the same shared subscription after SPENT was already observed,
    // throws on its first delivery, and receives the next polling tick cleanly.
    let secondAttempts = 0;
    const second = await manager.subscribe(mintUrl, 'proof_state', ['y1'], async () => {
      secondAttempts++;
      if (secondAttempts === 1) throw new Error('transient repository error');
    });

    await waitFor(() => secondAttempts >= 2);
    expect(secondAttempts).toBeGreaterThanOrEqual(2);
    expect(firstReceived.length).toBeGreaterThanOrEqual(2);

    await first.unsubscribe();
    await second.unsubscribe();
  });

  it('delivers 2^54 BigInt WS melt frames, on-chain outpoint updates, and repeated ticks across expiry', async () => {
    const sockets: ControlledSocket[] = [];
    const bigAmount = 2n ** 54n;
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter(),
        wsFactory: () => {
          const socket = new ControlledSocket();
          sockets.push(socket);
          return socket;
        },
        options: { fastPollingIntervalMs: 60_000, slowPollingIntervalMs: 60_000 },
        logger: new NullLogger(),
      }),
    );

    const bolt11Events: Array<{ change?: Array<{ amount: unknown }> }> = [];
    const bolt11Sub = await manager.subscribe<{ change?: Array<{ amount: unknown }> }>(
      mintUrl,
      'bolt11_melt_quote',
      ['m1'],
      (p) => {
        bolt11Events.push(p);
      },
    );
    const socket = sockets[0]!;
    socket.emit('open');

    // WS frame carries raw 2^54 bigint denomination; must survive JSONInt parsing and delivery.
    socket.notify(bolt11Sub.subId, {
      quote: 'm1',
      state: 'PAID',
      expiry: futureExpiry,
      payment_preimage: 'preimage-1',
      change: [{ id: 'k1', amount: bigAmount, C_: '02'.padEnd(66, 'a') }],
    });
    expect(bolt11Events).toHaveLength(1);
    expect(bolt11Events[0]!.change?.[0]?.amount).toBe(bigAmount);

    // On-chain melt quote delivers a later outpoint update even when state and expiry match.
    const onchainEvents: Array<{ outpoint?: string }> = [];
    const onchainSub = await manager.subscribe<{ outpoint?: string }>(
      mintUrl,
      'onchain_melt_quote',
      ['oc1'],
      (p) => {
        onchainEvents.push(p);
      },
    );
    socket.notify(onchainSub.subId, { quote: 'oc1', state: 'PAID', expiry: futureExpiry });
    socket.notify(onchainSub.subId, {
      quote: 'oc1',
      state: 'PAID',
      expiry: futureExpiry,
      outpoint: 'txid:0',
    });
    expect(onchainEvents.map((e) => e.outpoint)).toEqual([undefined, 'txid:0']);

    await bolt11Sub.unsubscribe();
    await onchainSub.unsubscribe();
  });

  it('preserves the armed polling deadline when replacement WS factory throws during offline repair', async () => {
    let now = 1000;
    const timers = new Map<number, { callback: () => void; delay: number }>();
    let nextTimer = 0;
    const dateSpy = spyOn(Date, 'now').mockImplementation(() => now);
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay = 0,
    ) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout').mockImplementation((id) => {
      timers.delete(id as unknown as number);
    });
    try {
      let finishPoll!: () => void;
      const checkProofStates = mock(
        () =>
          new Promise<Array<{ Y: string; state: string }>>((resolve) => {
            finishPoll = () => resolve([{ Y: 'y1', state: 'UNSPENT' }]);
          }),
      );
      const sockets: ControlledSocket[] = [];
      let failFactory = false;
      const manager = track(
        new SubscriptionManager({
          mintAdapter: createMockMintAdapter({
            checkProofStates: checkProofStates as unknown as MintAdapter['checkProofStates'],
          }),
          wsFactory: () => {
            if (failFactory) throw new Error('offline');
            const socket = new ControlledSocket();
            sockets.push(socket);
            return socket;
          },
          options: { fastPollingIntervalMs: 5000, slowPollingIntervalMs: 20000 },
          logger: new NullLogger(),
        }),
      );

      const sub = await manager.subscribe(mintUrl, 'proof_state', ['y1']);
      sockets[0]!.emit('open'); // poller moves to 20s slow cadence
      finishPoll();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect([...timers.values()].map((t) => t.delay)).toEqual([20000]);

      // Advance 2s (18s left on armed deadline), then run offline repair whose WS factory throws.
      now += 2000;
      failFactory = true;
      await manager.ensureSubscriptions();

      // Deadline must remain 18s (not clamped down to the 5s fast interval).
      expect([...timers.values()].map((t) => t.delay)).toEqual([18000]);
      await sub.unsubscribe();
    } finally {
      dateSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('resets poller to fast interval when an idle socket disconnects during an in-flight poll', async () => {
    let now = 1000;
    const timers = new Map<number, { callback: () => void; delay: number }>();
    let nextTimer = 0;
    const dateSpy = spyOn(Date, 'now').mockImplementation(() => now);
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay = 0,
    ) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout').mockImplementation((id) => {
      timers.delete(id as unknown as number);
    });
    try {
      let finishPoll!: () => void;
      const checkProofStates = mock(
        () =>
          new Promise<Array<{ Y: string; state: string }>>((resolve) => {
            finishPoll = () => resolve([{ Y: 'y1', state: 'UNSPENT' }]);
          }),
      );
      const sockets: ControlledSocket[] = [];
      const manager = track(
        new SubscriptionManager({
          mintAdapter: createMockMintAdapter({
            checkProofStates: checkProofStates as unknown as MintAdapter['checkProofStates'],
          }),
          wsFactory: () => {
            const socket = new ControlledSocket();
            sockets.push(socket);
            return socket;
          },
          options: { fastPollingIntervalMs: 20, slowPollingIntervalMs: 100 },
          logger: new NullLogger(),
        }),
      );

      const first = await manager.subscribe(mintUrl, 'proof_state', ['y1']);
      sockets[0]!.emit('open'); // poller switches to slow (100ms) while poll #1 is in flight
      await first.unsubscribe(); // disconnects idle socket and must reset poller to fast (20ms)

      const second = await manager.subscribe(mintUrl, 'proof_state', ['y2']);
      // Replacement socket has not opened yet; finishing poll #1 must schedule at fast interval (20ms).
      finishPoll();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect([...timers.values()].map((t) => t.delay)).toEqual([20]);
      await second.unsubscribe();
    } finally {
      dateSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('cleans up pending WebSocket subscribe IDs on send error and pre-ack unsubscribe', async () => {
    const sockets: ControlledSocket[] = [];
    let failSend = true;
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter(),
        wsFactory: () => {
          const socket = new ControlledSocket();
          const originalSend = socket.send.bind(socket);
          socket.send = (data: string) => {
            if (failSend) throw new Error('socket write failed');
            originalSend(data);
          };
          sockets.push(socket);
          return socket;
        },
        logger: new NullLogger(),
      }),
    );

    const keepOpen = await manager.subscribe(mintUrl, 'proof_state', ['keep']);
    sockets[0]!.emit('open'); // fails send for keepOpen -> pendingSubscribeById must stay empty
    const wsInternals = (
      manager as unknown as {
        channels: Map<string, { ws: { pendingSubscribeById: Map<number, string> } }>;
      }
    ).channels.get(mintUrl)!.ws;
    expect(wsInternals.pendingSubscribeById.size).toBe(0);

    failSend = false;
    const transient = await manager.subscribe(mintUrl, 'proof_state', ['transient']);
    expect(wsInternals.pendingSubscribeById.size).toBe(1);
    await transient.unsubscribe();
    expect(wsInternals.pendingSubscribeById.size).toBe(0);

    await keepOpen.unsubscribe();
  });

  it('rejects subscribe and subscribeBatch after dispose without opening channels', async () => {
    const sockets: ControlledSocket[] = [];
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter(),
        wsFactory: () => {
          const socket = new ControlledSocket();
          sockets.push(socket);
          return socket;
        },
        logger: new NullLogger(),
      }),
    );

    manager.dispose();

    await expect(manager.subscribe(mintUrl, 'proof_state', ['y1'])).rejects.toThrow(/disposed/i);
    await expect(manager.subscribeBatch(mintUrl, 'proof_state', ['y1', 'y2'])).rejects.toThrow(
      /disposed/i,
    );
    expect(sockets).toHaveLength(0);
  });
});
