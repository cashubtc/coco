import type { RealTimeTransport, TransportEvent } from './RealTimeTransport.ts';
import type { WsRequest } from './SubscriptionProtocol.ts';
import { WsConnectionManager, type WebSocketFactory } from './WsConnectionManager.ts';
import type { Logger } from '../logging/Logger.ts';
import type { MintAdapter } from './MintAdapter.ts';
import { PollingTransport } from './PollingTransport.ts';
import type { MintQuotePollingOperation } from '../quotes/MintQuotePolling.ts';

export interface HybridTransportOptions {
  /** Polling interval while WS is connected (default: 20000ms) */
  slowPollingIntervalMs?: number;
  /** Polling interval after WS fails (default: 5000ms) */
  fastPollingIntervalMs?: number;
}

/**
 * HybridTransport runs both WebSocket and polling transports in parallel.
 *
 * - WebSocket: Primary transport for real-time updates. One-shot per mint—no reconnection on failure.
 * - Polling: Backup transport always running. Runs fast (5s) until WS opens, then slows down (20s).
 * - SubscriptionManager compares observations from both transports before delivering them.
 */
export class HybridTransport implements RealTimeTransport {
  private readonly wsTransport: RealTimeTransport;
  private readonly pollingTransport: PollingTransport;
  private readonly options: Required<HybridTransportOptions>;

  // Track whether we've registered internal WS handlers for a mint
  private readonly hasInternalHandlersByMint = new Set<string>();

  constructor(
    wsFactory: WebSocketFactory,
    mintAdapter: MintAdapter,
    options?: HybridTransportOptions,
    logger?: Logger,
    mintQuotePolling?: MintQuotePollingOperation,
  ) {
    this.options = {
      slowPollingIntervalMs: options?.slowPollingIntervalMs ?? 20000,
      fastPollingIntervalMs: options?.fastPollingIntervalMs ?? 5000,
    };

    // Disable reconnection - we rely on polling as fallback
    this.wsTransport = new WsConnectionManager(wsFactory, logger, { disableReconnect: true });

    // Poll at the fast interval until a socket actually opens.
    this.pollingTransport = new PollingTransport(
      mintAdapter,
      { intervalMs: this.options.fastPollingIntervalMs },
      logger,
      mintQuotePolling,
    );
  }

  on(mintUrl: string, event: TransportEvent, handler: (evt: any) => void): void {
    this.ensureInternalHandlers(mintUrl);
    this.wsTransport.on(mintUrl, event, handler);
    this.pollingTransport.on(mintUrl, event, handler);
  }

  send(mintUrl: string, req: WsRequest, watchedQuoteIds?: ReadonlySet<string>): void {
    // Forward to BOTH transports - polling always needs to know about subscriptions
    this.wsTransport.send(mintUrl, req);
    this.pollingTransport.send(mintUrl, req, watchedQuoteIds);
  }

  closeAll(): void {
    this.wsTransport.closeAll();
    this.pollingTransport.closeAll();

    // Clear all state
    this.hasInternalHandlersByMint.clear();
  }

  closeMint(mintUrl: string): void {
    this.wsTransport.closeMint(mintUrl);
    this.pollingTransport.closeMint(mintUrl);

    // Clear per-mint state
    this.hasInternalHandlersByMint.delete(mintUrl);
  }

  ensure(): void {
    for (const mintUrl of this.hasInternalHandlersByMint) this.handleWsFailure(mintUrl);
    this.wsTransport.ensure();
    this.pollingTransport.ensure();
  }

  /**
   * Register internal WebSocket handlers to track connection state.
   * Only registers once per mint.
   */
  private ensureInternalHandlers(mintUrl: string): void {
    if (this.hasInternalHandlersByMint.has(mintUrl)) return;
    this.hasInternalHandlersByMint.add(mintUrl);

    // Track successful WS connection
    this.wsTransport.on(mintUrl, 'open', () => {
      this.pollingTransport.setIntervalForMint(mintUrl, this.options.slowPollingIntervalMs);
    });

    // Use fallback cadence on WS errors or closure (no automatic reconnect)
    for (const event of ['close', 'error'] as const) {
      this.wsTransport.on(mintUrl, event, () => this.handleWsFailure(mintUrl));
    }
  }

  /**
   * Use fallback cadence until a fresh socket opens.
   */
  private handleWsFailure(mintUrl: string): void {
    this.pollingTransport.setIntervalForMint(mintUrl, this.options.fastPollingIntervalMs);
  }
}
