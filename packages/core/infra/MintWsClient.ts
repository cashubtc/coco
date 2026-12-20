import { JSONInt } from '@cashu/cashu-ts';
import type { Logger } from '../logging/Logger.ts';
import type {
  SubscriptionKind,
  WsNotification,
  WsRequest,
  WsResponse,
} from './SubscriptionProtocol.ts';

export type WebSocketEvent = 'open' | 'message' | 'close' | 'error';

export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: WebSocketEvent, listener: (event: any) => void): void;
  removeEventListener(type: WebSocketEvent, listener: (event: any) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface MintWsClientCallbacks {
  onOpen: () => void;
  onCloseOrError: () => void;
  onNotification: (subId: string, payload: unknown) => void;
}

type Connection = {
  socket: WebSocketLike;
  open: boolean;
};

function buildWsUrl(baseMintUrl: string): string {
  const url = new URL(baseMintUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${path}/v1/ws`;
  return url.toString();
}

/**
 * Single-mint NUT-17 WebSocket wire client.
 *
 * Connections are one-shot (no automatic reconnect backoff); backup polling handles outages
 * and `repair()` replaces the socket on foreground resume while fencing retired callbacks.
 */
export class MintWsClient {
  private connection?: Connection;
  private nextId = 1;
  private readonly pendingSubscribeById = new Map<number, string>();
  private closed = false;

  constructor(
    private readonly mintUrl: string,
    private readonly wsFactory: WebSocketFactory,
    private readonly callbacks: MintWsClientCallbacks,
    private readonly logger?: Logger,
  ) {}

  connect(): void {
    this.openConnection(true);
  }

  private openConnection(notifyOnFactoryError: boolean): void {
    if (this.closed || this.connection) return;
    try {
      const socket = this.wsFactory(buildWsUrl(this.mintUrl));
      const connection: Connection = { socket, open: false };
      this.connection = connection;

      for (const event of ['open', 'message', 'error', 'close'] as const) {
        socket.addEventListener(event, (evt) => {
          // OS teardown and explicit repair may deliver callbacks long after replacement.
          if (this.connection !== connection) return;

          if (event === 'open') {
            if (connection.open) return;
            connection.open = true;
            this.callbacks.onOpen();
            return;
          }

          if (event === 'message') {
            this.handleMessage(evt);
            return;
          }

          if (event === 'close') {
            this.connection = undefined;
            this.pendingSubscribeById.clear();
          }
          this.callbacks.onCloseOrError();
        });
      }
    } catch (err) {
      // Offline/factory failures must leave polling and future repair available.
      this.logger?.warn('Failed to create WS connection', { mintUrl: this.mintUrl, err });
      if (notifyOnFactoryError) {
        this.callbacks.onCloseOrError();
      }
    }
  }

  /** Send a NUT-17 subscribe frame on a live socket; opening replays current subscriptions. */
  subscribe(subId: string, kind: SubscriptionKind, filters: string[]): void {
    if (!this.connection?.open || filters.length === 0) return;
    const id = this.nextId++;
    this.pendingSubscribeById.set(id, subId);
    const req: WsRequest = {
      jsonrpc: '2.0',
      method: 'subscribe',
      params: { kind, subId, filters },
      id,
    };
    if (!this.sendRaw(req)) {
      this.pendingSubscribeById.delete(id);
    }
  }

  unsubscribe(subId: string): void {
    for (const [id, pendingSubId] of this.pendingSubscribeById) {
      if (pendingSubId === subId) this.pendingSubscribeById.delete(id);
    }
    if (!this.connection?.open) return;
    const req: WsRequest = {
      jsonrpc: '2.0',
      method: 'unsubscribe',
      params: { subId },
      id: this.nextId++,
    };
    this.sendRaw(req);
  }

  /** Replace the socket regardless of apparent liveness; returns before remote readiness. */
  repair(): void {
    if (this.closed) return;
    this.retireConnection();
    // Proactive repair already configures fallback polling without clamping the armed deadline.
    this.openConnection(false);
  }

  /** Close the current socket without permanently closing this client (for idle teardown). */
  disconnect(): void {
    this.retireConnection();
  }

  close(): void {
    this.closed = true;
    this.retireConnection();
  }

  private sendRaw(req: WsRequest): boolean {
    const connection = this.connection;
    if (!connection?.open) return false;
    try {
      connection.socket.send(JSON.stringify(req));
      return true;
    } catch (err) {
      this.logger?.error('WS send error', { mintUrl: this.mintUrl, err });
      return false;
    }
  }

  private retireConnection(): void {
    this.pendingSubscribeById.clear();
    const connection = this.connection;
    // Fence synchronous close callbacks too, before touching the external socket.
    this.connection = undefined;
    try {
      connection?.socket.close(1000, 'Connection retired');
    } catch (err) {
      this.logger?.warn('Error while closing WS', { mintUrl: this.mintUrl, err });
    }
  }

  private handleMessage(evt: { data?: unknown }): void {
    try {
      const data = typeof evt?.data === 'string' ? evt.data : evt?.data?.toString?.();
      if (!data) return;
      // Parse once with JSONInt so integers above MAX_SAFE_INTEGER survive intact (ADR-0007).
      const parsed = JSONInt.parse(data) as WsNotification<unknown> | WsResponse;
      this.logger?.debug('Received WS message', {
        mintUrl: this.mintUrl,
        hasMethod: 'method' in parsed,
        method: 'method' in parsed ? parsed.method : undefined,
        hasId: 'id' in parsed,
        id: 'id' in parsed ? parsed.id : undefined,
        hasResult: 'result' in parsed,
        hasError: 'error' in parsed,
      });

      if ('method' in parsed && parsed.method === 'subscribe') {
        const subId = parsed.params?.subId;
        if (typeof subId === 'string' && subId.length > 0) {
          this.callbacks.onNotification(subId, parsed.params.payload);
        }
        return;
      }

      if ('error' in parsed && parsed.error) {
        const respId = Number(parsed.id);
        const maybeSubId = Number.isFinite(respId)
          ? this.pendingSubscribeById.get(respId)
          : undefined;
        if (maybeSubId) {
          this.pendingSubscribeById.delete(respId);
          this.logger?.error('Subscribe request rejected', {
            mintUrl: this.mintUrl,
            id: parsed.id,
            subId: maybeSubId,
            code: parsed.error.code,
            message: parsed.error.message,
          });
        } else {
          this.logger?.error('WS request error', {
            mintUrl: this.mintUrl,
            id: parsed.id,
            code: parsed.error.code,
            message: parsed.error.message,
          });
        }
        return;
      }

      if ('result' in parsed && parsed.result) {
        const respId = Number(parsed.id);
        if (Number.isFinite(respId) && this.pendingSubscribeById.has(respId)) {
          const subId = this.pendingSubscribeById.get(respId);
          this.pendingSubscribeById.delete(respId);
          this.logger?.info('Subscribe request accepted', {
            mintUrl: this.mintUrl,
            id: parsed.id,
            subId: subId || parsed.result.subId,
          });
        } else {
          this.logger?.debug('Unmatched subscribe response', {
            mintUrl: this.mintUrl,
            id: parsed.id,
            respId,
            pendingMapSize: this.pendingSubscribeById.size,
          });
        }
      }
    } catch (err) {
      this.logger?.error('WS message handling error', { mintUrl: this.mintUrl, err });
    }
  }
}
