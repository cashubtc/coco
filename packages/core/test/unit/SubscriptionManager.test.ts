import { Amount, JSONInt } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { MintAdapter } from '../../infra/MintAdapter.ts';
import type { WebSocketEvent, WebSocketLike } from '../../infra/MintWsClient.ts';
import { SubscriptionManager } from '../../infra/SubscriptionManager.ts';
import type { WsRequest } from '../../infra/SubscriptionProtocol.ts';
import { NullLogger, type Logger } from '../../logging/index.ts';
import { waitFor } from '../waitFor.ts';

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

    const received: unknown[] = [];
    const { unsubscribe } = await manager.subscribe(
      mintUrl,
      'bolt11_mint_quote',
      ['quote1'],
      (payload) => {
        received.push(payload);
      },
    );

    await waitFor(() => received.length === 1);
    expect(received[0]).toBe(normalized);
    expect(checkMintQuote).toHaveBeenCalledTimes(1);
    await unsubscribe();
  });

  it('deduplicates melt and proof states in polling-only mode and delivers PAID melt change updates', async () => {
    let meltCalls = 0;
    const checkMeltQuote = mock(async () => {
      meltCalls++;
      if (meltCalls <= 2) {
        return { quote: 'melt-1', state: 'PAID', expiry: 100, payment_preimage: null };
      }
      return {
        quote: 'melt-1',
        state: 'PAID',
        expiry: 100,
        payment_preimage: 'preimage-1',
        change: [{ id: 'k1', amount: 1, C_: '02'.padEnd(66, 'a') }],
      };
    });
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter({
          checkMeltQuote: checkMeltQuote as unknown as MintAdapter['checkMeltQuote'],
        }),
        options: { fastPollingIntervalMs: 5 },
        logger: new NullLogger(),
      }),
    );

    const received: Array<{ state: string; change?: unknown }> = [];
    const sub = await manager.subscribe<{ state: string; change?: unknown }>(
      mintUrl,
      'bolt11_melt_quote',
      ['melt-1'],
      (payload) => {
        received.push(payload);
      },
    );

    await waitFor(() => meltCalls >= 3 && received.length === 2);
    expect(received).toHaveLength(2);
    expect(received[0]!.change).toBeUndefined();
    expect(Array.isArray(received[1]!.change)).toBe(true);
    await sub.unsubscribe();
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

  it('retries polling observations after callback failure or explicit resetDeduplication', async () => {
    let proofPolls = 0;
    const checkProofStates = mock(async (_url: string, ys: string[]) => {
      proofPolls++;
      return ys.map((Y) => ({ Y, state: 'SPENT' }));
    });
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter({
          checkProofStates: checkProofStates as unknown as MintAdapter['checkProofStates'],
        }),
        options: { fastPollingIntervalMs: 5 },
        logger: new NullLogger(),
      }),
    );

    let resetAttempts = 0;
    const resetSub = await manager.subscribe<{ Y: string; state: string }>(
      mintUrl,
      'proof_state',
      ['y-reset'],
      (_payload, meta) => {
        resetAttempts++;
        if (resetAttempts === 1) meta?.resetDeduplication?.();
      },
    );

    await waitFor(() => resetAttempts >= 2 && proofPolls >= 3);
    // Retried once after resetDeduplication(), then deduplicated once processing succeeded.
    expect(resetAttempts).toBe(2);
    await resetSub.unsubscribe();

    let throwAttempts = 0;
    const throwSub = await manager.subscribe<{ Y: string; state: string }>(
      mintUrl,
      'proof_state',
      ['y-throw'],
      async () => {
        throwAttempts++;
        if (throwAttempts === 1) throw new Error('transient repository error');
      },
    );

    await waitFor(() => throwAttempts >= 2);
    expect(throwAttempts).toBe(2);
    await throwSub.unsubscribe();
  });

  it('tracks deduplication per callback so late joiners see SPENT and failures only retry the failing callback', async () => {
    let polls = 0;
    const checkProofStates = mock(async (_url: string, ys: string[]) => {
      polls++;
      return ys.map((Y) => ({ Y, state: 'SPENT' }));
    });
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
    await waitFor(() => firstReceived.length === 1);

    // Second subscriber joins the same shared subscription after SPENT was already delivered to first.
    let secondAttempts = 0;
    const second = await manager.subscribe(mintUrl, 'proof_state', ['y1'], () => {
      secondAttempts++;
      if (secondAttempts === 1) throw new Error('transient failure');
    });

    await waitFor(() => secondAttempts >= 2 && polls >= 4);
    expect(secondAttempts).toBe(2);
    // First subscriber already succeeded and must not receive duplicates when second joins or retries.
    expect(firstReceived).toHaveLength(1);

    await first.unsubscribe();
    await second.unsubscribe();
  });

  it('normalizes melt change amounts (including 2^54 BigInt), tracks on-chain outpoint, and re-delivers across expiry', async () => {
    const sockets: ControlledSocket[] = [];
    const bigAmount = 2n ** 54n;
    const changeEntryHttp = { id: 'k1', amount: Amount.from(bigAmount), C_: '02'.padEnd(66, 'a') };
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    let bolt11Polls = 0;
    const checkMeltQuote = mock(async () => {
      bolt11Polls++;
      return {
        quote: 'm1',
        state: 'PAID',
        expiry: futureExpiry,
        payment_preimage: 'preimage-1',
        change: [changeEntryHttp],
      };
    });
    const checkMeltQuoteOnchain = mock(() => new Promise(() => {}));
    const manager = track(
      new SubscriptionManager({
        mintAdapter: createMockMintAdapter({
          checkMeltQuote: checkMeltQuote as unknown as MintAdapter['checkMeltQuote'],
          checkMeltQuoteOnchain:
            checkMeltQuoteOnchain as unknown as MintAdapter['checkMeltQuoteOnchain'],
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

    const bolt11Events: unknown[] = [];
    const bolt11Sub = await manager.subscribe(mintUrl, 'bolt11_melt_quote', ['m1'], (p) => {
      bolt11Events.push(p);
    });
    const socket = sockets[0]!;
    socket.emit('open');

    // WS frame carries raw 2^54 bigint denomination; must not throw in JSON.stringify.
    socket.notify(bolt11Sub.subId, {
      quote: 'm1',
      state: 'PAID',
      expiry: futureExpiry,
      payment_preimage: 'preimage-1',
      change: [{ id: 'k1', amount: bigAmount, C_: '02'.padEnd(66, 'a') }],
    });
    expect(bolt11Events).toHaveLength(1);

    // Subsequent HTTP poll returning identical change with cashu-ts Amount must deduplicate.
    await waitFor(() => bolt11Polls >= 2);
    expect(bolt11Events).toHaveLength(1);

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

    // Unchanged UNPAID melt quote re-delivers once when the clock crosses expiry so watchers retire it.
    let now = Date.now();
    const shortExpiry = Math.floor(now / 1000) + 10;
    const dateSpy = spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const unpaidEvents: unknown[] = [];
      const unpaidSub = await manager.subscribe(mintUrl, 'bolt11_melt_quote', ['u1'], (p) => {
        unpaidEvents.push(p);
      });
      socket.notify(unpaidSub.subId, { quote: 'u1', state: 'UNPAID', expiry: shortExpiry });
      socket.notify(unpaidSub.subId, { quote: 'u1', state: 'UNPAID', expiry: shortExpiry });
      expect(unpaidEvents).toHaveLength(1);
      now = shortExpiry * 1000;
      socket.notify(unpaidSub.subId, { quote: 'u1', state: 'UNPAID', expiry: shortExpiry });
      socket.notify(unpaidSub.subId, { quote: 'u1', state: 'UNPAID', expiry: shortExpiry });
      expect(unpaidEvents).toHaveLength(2);
      await unpaidSub.unsubscribe();
    } finally {
      dateSpy.mockRestore();
    }

    await bolt11Sub.unsubscribe();
    await onchainSub.unsubscribe();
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
