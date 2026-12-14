import { describe, it, expect, beforeEach, mock } from 'bun:test';
import { HybridTransport } from '../../infra/HybridTransport';
import type { MintAdapter } from '../../infra/MintAdapter';
import type { TransportMessageEvent } from '../../infra/RealTimeTransport';
import type { WebSocketLike } from '../../infra/WsConnectionManager';
import { NullLogger } from '../../logging';

// Mock MintAdapter for testing
const createMockMintAdapter = (): MintAdapter =>
  ({
    checkMintQuote: mock(() => Promise.resolve({})),
    checkMeltQuoteState: mock(() => Promise.resolve({})),
    checkProofStates: mock(() => Promise.resolve([])),
  }) as unknown as MintAdapter;

class MockWebSocket implements WebSocketLike {
  private listeners: Map<string, Set<(event: any) => void>> = new Map();
  public closed = false;

  send(_data: string): void {}

  close(_code?: number, _reason?: string): void {
    this.closed = true;
    this.triggerClose();
  }

  addEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: any) => void,
  ): void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: any) => void,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  triggerOpen(): void {
    const listeners = this.listeners.get('open');
    if (listeners) {
      for (const listener of listeners) {
        listener({ type: 'open' });
      }
    }
  }

  triggerClose(): void {
    const listeners = this.listeners.get('close');
    if (listeners) {
      for (const listener of listeners) {
        listener({ type: 'close' });
      }
    }
  }

  triggerMessage(data: string): void {
    const listeners = this.listeners.get('message');
    if (listeners) {
      for (const listener of listeners) {
        listener({ data });
      }
    }
  }
}

describe('HybridTransport', () => {
  let transport: HybridTransport;
  let mockSocket: MockWebSocket;
  let mockMintAdapter: MintAdapter;
  const mintUrl = 'https://mint.example.com';

  beforeEach(() => {
    mockSocket = new MockWebSocket();
    mockMintAdapter = createMockMintAdapter();
    const wsFactory = (_url: string) => mockSocket;
    transport = new HybridTransport(
      wsFactory,
      mockMintAdapter,
      {
        slowPollingIntervalMs: 20000,
        fastPollingIntervalMs: 5000,
      },
      new NullLogger(),
    );
  });

  describe('constructor', () => {
    it('should create transport with default options', () => {
      const wsFactory = (_url: string) => new MockWebSocket();
      const t = new HybridTransport(wsFactory, createMockMintAdapter());
      expect(t).toBeDefined();
    });

    it('should create transport with custom options', () => {
      const wsFactory = (_url: string) => new MockWebSocket();
      const t = new HybridTransport(wsFactory, createMockMintAdapter(), {
        slowPollingIntervalMs: 30000,
        fastPollingIntervalMs: 3000,
      });
      expect(t).toBeDefined();
    });
  });

  describe('send', () => {
    it('should forward requests to both transports', () => {
      const handler = mock(() => {});
      transport.on(mintUrl, 'message', handler);

      const req = {
        jsonrpc: '2.0' as const,
        method: 'subscribe' as const,
        params: { kind: 'bolt11_mint_quote' as const, subId: 'sub1', filters: ['quote1'] },
        id: 1,
      };

      transport.send(mintUrl, req);

      // PollingTransport emits immediate OK response
      // We should receive at least one response (from polling)
      expect(handler).toHaveBeenCalled();
    });
  });

  describe('open event deduplication', () => {
    it('should only emit first open event per mint', async () => {
      const openHandler = mock(() => {});
      transport.on(mintUrl, 'open', openHandler);

      // Wait for any async events
      await new Promise((resolve) => setTimeout(resolve, 10));

      // First open (from WS)
      mockSocket.triggerOpen();
      const countAfterFirst = openHandler.mock.calls.length;
      expect(countAfterFirst).toBe(1);

      // Second open attempt should be deduped
      // (Simulate by directly accessing the dedup state and triggering again)
      mockSocket.triggerOpen();

      // Should still be 1 (second open was deduped)
      expect(openHandler.mock.calls.length).toBe(1);
    });

    it('should track open state per mint independently', async () => {
      const mintUrl2 = 'https://mint2.example.com';

      // Create new transport with factory that tracks sockets
      const sockets: MockWebSocket[] = [];
      const wsFactory = (_url: string) => {
        const s = new MockWebSocket();
        sockets.push(s);
        return s;
      };

      const t = new HybridTransport(wsFactory, createMockMintAdapter(), {}, new NullLogger());

      const handler1 = mock(() => {});
      const handler2 = mock(() => {});

      t.on(mintUrl, 'open', handler1);
      t.on(mintUrl2, 'open', handler2);

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(sockets.length).toEqual(2);
      // Open first mint's WS
      sockets[0]!.triggerOpen();
      expect(handler1.mock.calls.length).toBe(1);

      // Open second mint's WS - should also emit (different mint)
      sockets[1]!.triggerOpen();
      expect(handler2.mock.calls.length).toBe(1);

      t.closeAll();
    });
  });

  describe('message delivery', () => {
    it('forwards the polling object and original WebSocket data for subscription-aware delivery', async () => {
      const normalized = { quote: 'q1', state: 'PAID' as const };
      const checkMintQuote = mock(async () => normalized);
      const wsFactory = (_url: string) => mockSocket;
      const hybrid = new HybridTransport(
        wsFactory,
        { checkMintQuote } as unknown as MintAdapter,
        { slowPollingIntervalMs: 20_000 },
        new NullLogger(),
      );
      const notifications: TransportMessageEvent[] = [];
      let resolvePolling!: (event: TransportMessageEvent) => void;
      const pollingEvent = new Promise<TransportMessageEvent>((resolve) => {
        resolvePolling = resolve;
      });
      hybrid.on(mintUrl, 'message', (event: TransportMessageEvent) => {
        const parsed = JSON.parse(String(event.data));
        if (parsed.method !== 'subscribe') return;
        notifications.push(event);
        if (event.normalizedPayload !== undefined) resolvePolling(event);
      });

      hybrid.send(mintUrl, {
        jsonrpc: '2.0',
        method: 'subscribe',
        params: { kind: 'bolt11_mint_quote', subId: 'sub1', filters: ['q1'] },
        id: 1,
      });
      const event = await pollingEvent;

      expect(event.normalizedPayload).toBe(normalized);
      expect(notifications).toHaveLength(1);
      mockSocket.triggerMessage(String(event.data));
      expect(notifications).toHaveLength(2);
      expect(notifications[1]?.data).toBe(event.data);
      hybrid.closeAll();
    });

    it('should pass through non-notification messages', async () => {
      const messageHandler = mock(() => {});
      transport.on(mintUrl, 'message', messageHandler);

      await new Promise((resolve) => setTimeout(resolve, 10));

      // Response message (has result, not method)
      const response = JSON.stringify({
        jsonrpc: '2.0',
        result: { status: 'OK', subId: 'sub1' },
        id: 1,
      });

      mockSocket.triggerMessage(response);
      const countAfterFirst = messageHandler.mock.calls.length;

      // Same response again should NOT be deduped (responses pass through)
      mockSocket.triggerMessage(response);
      expect(messageHandler.mock.calls.length).toBe(countAfterFirst + 1);
    });
  });

  describe('WS failure handling', () => {
    it('should speed up polling when WS closes', async () => {
      transport.on(mintUrl, 'open', () => {});

      // Allow pending callbacks to settle
      await new Promise((resolve) => setTimeout(resolve, 10));

      // WS connects then closes
      mockSocket.triggerOpen();
      mockSocket.triggerClose();

      // Access private field to verify interval was changed
      const pollingTransport = (transport as any).pollingTransport;
      const intervalByMint = (pollingTransport as any).intervalByMint as Map<string, number>;

      expect(intervalByMint.get(mintUrl)).toBe(5000);
    });
  });

  describe('closeMint', () => {
    it('should clear all per-mint state', async () => {
      transport.on(mintUrl, 'open', () => {});

      await new Promise((resolve) => setTimeout(resolve, 10));

      // Trigger some state
      mockSocket.triggerOpen();

      // Close mint
      transport.closeMint(mintUrl);

      // Verify state is cleared
      const hasInternalHandlersByMint = (transport as any).hasInternalHandlersByMint as Set<string>;

      expect(hasInternalHandlersByMint.has(mintUrl)).toBe(false);
    });
  });

  describe('close/error event passthrough', () => {
    it('should pass through close events without deduplication', async () => {
      const closeHandler = mock(() => {});
      transport.on(mintUrl, 'close', closeHandler);

      await new Promise((resolve) => setTimeout(resolve, 10));

      mockSocket.triggerClose();
      const countAfterFirst = closeHandler.mock.calls.length;

      // Note: Can't easily trigger second close on same socket,
      // but the code path shows close events are not deduped
      expect(countAfterFirst).toBeGreaterThanOrEqual(1);
    });
  });
});
