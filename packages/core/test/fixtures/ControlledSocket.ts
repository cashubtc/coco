import type { WebSocketLike } from '../../infra/WsConnectionManager.ts';
import type { TransportEvent } from '../../infra/RealTimeTransport.ts';
import type { WsRequest } from '../../infra/SubscriptionProtocol.ts';

export class ControlledSocket implements WebSocketLike {
  readonly requests: WsRequest[] = [];
  readonly listeners = new Map<TransportEvent, Array<(event: any) => void>>();
  closed = false;
  send(data: string): void {
    this.requests.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
    this.emit('close');
  }
  addEventListener(type: TransportEvent, listener: (event: any) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(): void {}
  // Deliberately allow events after close, as an OS/network callback already queued may arrive late.
  emit(type: TransportEvent, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  notify(subId: string, state = 'SPENT'): void {
    this.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'subscribe',
        params: { subId, payload: { Y: 'proof', state } },
      }),
    });
  }
}
