import { JSONInt } from '@cashu/cashu-ts';
import {
  mintQuoteNotificationSignature,
  normalizeMintQuoteNotification,
} from './MintQuoteNotification.ts';
import type { DefaultSupportedMintQuoteMethod } from '../api/QuoteApi.ts';
import { mintQuoteMethodForKind } from './SubscriptionProtocol.ts';
import type { MintMethodQuoteSnapshot } from '../operations/mint/MintMethodHandler.ts';
import type { Logger } from '../logging/Logger.ts';
import type { WebSocketFactory } from './WsConnectionManager.ts';
import type { RealTimeTransport, TransportMessageEvent } from './RealTimeTransport.ts';
import type { MintAdapter } from './MintAdapter.ts';
import { PollingTransport } from './PollingTransport.ts';
import { HybridTransport } from './HybridTransport.ts';
import { generateSubId, normalizeMintUrl } from '../utils.ts';
import type { MintQuotePollingOperation } from '../quotes/MintQuotePolling.ts';

import type {
  WsRequest,
  WsResponse,
  WsNotification,
  SubscriptionKind,
  UnsubscribeHandler,
} from './SubscriptionProtocol.ts';

export type { UnsubscribeHandler };

export type SubscriptionCallback<TPayload = unknown> = (payload: TPayload) => void | Promise<void>;

// The watcher may share a wire subscription with ordinary callbacks. Only it can tell
// whether a previous SPENT was committed, so leave coalescing to that callback.
const proofObservers = new WeakSet<SubscriptionCallback<never>>();

export function includeRepeatedSpent<T>(
  callback: SubscriptionCallback<T>,
): SubscriptionCallback<T> {
  proofObservers.add(callback);
  return callback;
}

type PayloadForKind<K extends SubscriptionKind> =
  K extends `${infer M extends DefaultSupportedMintQuoteMethod}_mint_quote`
    ? MintMethodQuoteSnapshot<M>
    : unknown;

export interface SubscriptionManagerOptions {
  /** Slow polling interval while WS is connected (default: 20000ms) */
  slowPollingIntervalMs?: number;
  /** Fast polling interval after WS fails (default: 5000ms) */
  fastPollingIntervalMs?: number;
}

interface ActiveSubscription<TPayload = unknown> {
  subId: string;
  mintUrl: string;
  kind: SubscriptionKind;
  filters: string[];
  callbacks: Set<SubscriptionCallback<TPayload>>;
  watchedQuoteIds?: ReadonlySet<string>;
  lastSignatures: Map<string, string>;
}

export class SubscriptionManager {
  private readonly nextIdByMint = new Map<string, number>();
  private readonly subscriptions = new Map<string, ActiveSubscription<unknown>>();
  private readonly activeByMint = new Map<string, Set<string>>();
  private readonly pendingSubscribeByMint = new Map<string, Map<number, string>>();
  private readonly transportByMint = new Map<string, RealTimeTransport>();
  private readonly logger?: Logger;
  private readonly messageHandlerByMint = new Map<string, (evt: any) => void>();
  private readonly openHandlerByMint = new Map<string, (evt: any) => void>();
  private readonly wsFactory?: WebSocketFactory;
  private readonly mintAdapter: MintAdapter;
  private readonly mintQuotePolling?: MintQuotePollingOperation;
  private readonly options: Required<SubscriptionManagerOptions>;
  private repair?: Promise<void>;
  private closeGeneration = 0;

  constructor(
    wsFactoryOrManager: WebSocketFactory | RealTimeTransport,
    mintAdapter: MintAdapter,
    logger?: Logger,
    options?: SubscriptionManagerOptions,
    mintQuotePolling?: MintQuotePollingOperation,
  ) {
    this.logger = logger;
    this.mintAdapter = mintAdapter;
    this.mintQuotePolling = mintQuotePolling;
    this.options = {
      slowPollingIntervalMs: options?.slowPollingIntervalMs ?? 20000,
      fastPollingIntervalMs: options?.fastPollingIntervalMs ?? 5000,
    };
    if (typeof wsFactoryOrManager === 'function') {
      this.wsFactory = wsFactoryOrManager;
    } else {
      // Allow direct injection of a transport for tests; use it for all mints
      const injected = wsFactoryOrManager;
      this.transportByMint.set('*', injected);
    }
  }

  /**
   * Get or create a transport for a mint.
   *
   * Uses HybridTransport (WS + polling in parallel) when a wsFactory is available.
   * HybridTransport handles WS failures gracefully by speeding up polling, so we
   * don't need to check mint capabilities or WebSocket availability upfront.
   *
   * Falls back to pure PollingTransport only when no wsFactory is provided.
   */
  private getTransport(mintUrl: string): RealTimeTransport {
    const injected = this.transportByMint.get('*');
    if (injected) return injected;
    let t = this.transportByMint.get(mintUrl);
    if (t) return t;

    if (this.wsFactory) {
      // Use HybridTransport: runs both WS and polling in parallel.
      // If WS fails (no WebSocket in environment, mint doesn't support it, etc.),
      // the transport automatically speeds up polling as a fallback.
      t = new HybridTransport(
        this.wsFactory,
        this.mintAdapter,
        {
          slowPollingIntervalMs: this.options.slowPollingIntervalMs,
          fastPollingIntervalMs: this.options.fastPollingIntervalMs,
        },
        this.logger,
        this.mintQuotePolling,
      );
    } else {
      // No wsFactory available, use polling only at fast interval
      t = new PollingTransport(
        this.mintAdapter,
        { intervalMs: this.options.fastPollingIntervalMs },
        this.logger,
        this.mintQuotePolling,
      );
    }
    this.transportByMint.set(mintUrl, t);
    return t;
  }

  private getNextId(mintUrl: string): number {
    const current = this.nextIdByMint.get(mintUrl) ?? 0;
    const next = current + 1;
    this.nextIdByMint.set(mintUrl, next);
    return next;
  }

  private ensureMessageListener(mintUrl: string): void {
    if (this.messageHandlerByMint.has(mintUrl)) return;
    const handler = (evt: TransportMessageEvent) => {
      try {
        const data = typeof evt.data === 'string' ? evt.data : evt.data?.toString?.();
        if (!data) return;
        const parsed = JSON.parse(data) as WsNotification<unknown> | WsResponse;
        this.logger?.debug('Received WS message', {
          mintUrl,
          hasMethod: 'method' in parsed,
          method: 'method' in parsed ? parsed.method : undefined,
          hasId: 'id' in parsed,
          id: 'id' in parsed ? parsed.id : undefined,
          hasResult: 'result' in parsed,
          hasError: 'error' in parsed,
        });
        if ('method' in parsed && parsed.method === 'subscribe') {
          const subId = parsed.params?.subId;
          const active = subId ? this.subscriptions.get(subId) : undefined;
          if (active && active.mintUrl === mintUrl && subId) {
            this.deliverSubscriptionPayload(
              mintUrl,
              subId,
              active,
              (parsed as WsNotification<unknown>).params.payload,
              evt,
            );
          }
        } else if ('error' in parsed && (parsed as WsResponse).error) {
          const resp = parsed as WsResponse;
          const respId = Number((resp as any).id);
          const err = resp.error!;
          const pendingMap = this.pendingSubscribeByMint.get(mintUrl);
          const maybeSubId =
            Number.isFinite(respId) && pendingMap ? pendingMap.get(respId) : undefined;
          if (maybeSubId) {
            pendingMap?.delete(respId);
            this.logger?.error('Subscribe request rejected', {
              mintUrl,
              id: resp.id,
              subId: maybeSubId,
              code: err.code,
              message: err.message,
            });
          } else {
            this.logger?.error('WS request error', {
              mintUrl,
              id: resp.id,
              code: err.code,
              message: err.message,
            });
          }
        } else if ('result' in parsed && (parsed as WsResponse).result) {
          const resp = parsed as WsResponse;
          const respId = Number((resp as any).id);
          const pendingMap = this.pendingSubscribeByMint.get(mintUrl);
          if (Number.isFinite(respId) && pendingMap && pendingMap.has(respId)) {
            const subId = pendingMap.get(respId);
            pendingMap.delete(respId);
            this.logger?.info('Subscribe request accepted', {
              mintUrl,
              id: resp.id,
              subId: subId || resp.result?.subId,
            });
          } else {
            // Log unmatched responses for debugging
            this.logger?.debug('Unmatched subscribe response', {
              mintUrl,
              id: resp.id,
              respId,
              hasPendingMap: !!pendingMap,
              pendingMapSize: pendingMap?.size ?? 0,
            });
          }
        }
      } catch (err) {
        this.logger?.error('WS message handling error', { mintUrl, err });
      }
    };
    const t = this.getTransport(mintUrl);
    t.on(mintUrl, 'message', handler);
    this.messageHandlerByMint.set(mintUrl, handler);

    // Also ensure an 'open' listener that re-subscribes active subs on reconnect
    const onOpen = (_evt: any) => {
      try {
        this.reSubscribeMint(mintUrl);
      } catch (err) {
        this.logger?.error('Failed to handle open event', { mintUrl, err });
      }
    };
    const t2 = this.getTransport(mintUrl);
    t2.on(mintUrl, 'open', onOpen);
    this.openHandlerByMint.set(mintUrl, onOpen);
  }

  private deliverSubscriptionPayload(
    mintUrl: string,
    subId: string,
    active: ActiveSubscription<unknown>,
    payload: unknown,
    evt: TransportMessageEvent,
  ): void {
    const method = mintQuoteMethodForKind(active.kind);
    let deliveredPayload = payload;
    let repeatedSpent = false;
    if (method) {
      // The envelope was parsed for routing. Read raw mint amounts from the original text
      // before JS number rounding, or use the exact object already obtained by polling.
      const quote =
        evt.normalizedPayload !== undefined
          ? (evt.normalizedPayload as MintMethodQuoteSnapshot<DefaultSupportedMintQuoteMethod>)
          : normalizeMintQuoteNotification(
              method,
              (JSONInt.parse(String(evt.data)) as WsNotification<unknown>).params.payload,
            );
      if (!quote || quote.method !== method || !active.filters.includes(quote.quote)) return;
      // Deduplicate mint callbacks in polling-only mode too. Manager's poll persists the
      // quote before delivery and retries failed writes on subsequent polling turns.
      const signature = mintQuoteNotificationSignature(quote);
      if (active.lastSignatures.get(quote.quote) === signature) return;
      active.lastSignatures.set(quote.quote, signature);
      deliveredPayload = quote;
    } else {
      if (this.wsFactory && payload && typeof payload === 'object') {
        const observation = payload as {
          Y?: string;
          quote?: string;
          state?: unknown;
          expiry?: unknown;
        };
        if (observation.state !== undefined) {
          const key = observation.Y ?? observation.quote ?? '';
          const expiry = typeof observation.expiry === 'number' ? observation.expiry || null : null;
          const signature = JSON.stringify([observation.state, expiry]);
          if (active.lastSignatures.get(key) === signature) {
            if (active.kind !== 'proof_state' || observation.state !== 'SPENT') return;
            repeatedSpent = true;
          } else active.lastSignatures.set(key, signature);
        }
      }
      if (active.kind.endsWith('_melt_quote') && evt.normalizedPayload !== undefined) {
        deliveredPayload = evt.normalizedPayload;
      }
    }

    for (const cb of active.callbacks) {
      if (repeatedSpent && !proofObservers.has(cb)) continue;
      try {
        Promise.resolve(cb(deliveredPayload)).catch((err) =>
          this.logger?.error('Subscription callback error', { mintUrl, subId, err }),
        );
      } catch (err) {
        this.logger?.error('Subscription callback error', { mintUrl, subId, err });
      }
    }
  }

  /** Mint quote callbacks receive normalized accounting over both WebSocket and polling. */
  async subscribe<TPayload = unknown, K extends SubscriptionKind = SubscriptionKind>(
    mintUrl: string,
    kind: K,
    filters: string[],
    onNotification?: SubscriptionCallback<TPayload & PayloadForKind<K>>,
  ): Promise<{ subId: string; unsubscribe: UnsubscribeHandler }> {
    if (!filters || filters.length === 0) {
      throw new Error('filters must be a non-empty array');
    }

    mintUrl = normalizeMintUrl(mintUrl);
    // Check if there's already an active subscription with the same filters
    // If so, reuse it by adding the callback instead of creating a new subscription
    // Filters are matched by: mintUrl, kind, and sorted filter arrays (order doesn't matter)
    const filtersKey = JSON.stringify([...filters].sort());
    for (const [existingSubId, existingSub] of this.subscriptions.entries()) {
      if (
        !existingSub.watchedQuoteIds &&
        existingSub.mintUrl === mintUrl &&
        existingSub.kind === kind &&
        JSON.stringify([...existingSub.filters].sort()) === filtersKey
      ) {
        // Found matching subscription - add callback to it
        if (onNotification) {
          existingSub.callbacks.add(onNotification as unknown as SubscriptionCallback<unknown>);
          this.logger?.debug('Reusing existing subscription', {
            mintUrl,
            kind,
            subId: existingSubId,
            filterCount: filters.length,
          });
        }
        return {
          subId: existingSubId,
          unsubscribe: async () => {
            if (onNotification) {
              this.removeCallback(existingSubId, onNotification);
            }
            // Only unsubscribe if no callbacks remain
            if (existingSub.callbacks.size === 0) {
              await this.unsubscribe(mintUrl, existingSubId);
            }
          },
        };
      }
    }

    return this.openSubscription(mintUrl, kind, filters, onNotification);
  }

  /** Internal subscription capability wired only to the mint quote watcher. */
  static forMintQuoteWatcher(manager: SubscriptionManager) {
    return <TPayload>(
      mintUrl: string,
      kind: Extract<SubscriptionKind, `${string}_mint_quote`>,
      quoteIds: ReadonlySet<string>,
      onNotification: SubscriptionCallback<TPayload>,
    ) => {
      const filters = [...quoteIds];
      // A single quote uses ordinary unsubscribe when its watch ends.
      if (filters.length === 1) return manager.subscribe(mintUrl, kind, filters, onNotification);
      // A watcher-owned batch may shrink while its original socket stays open.
      return manager.openSubscription(
        normalizeMintUrl(mintUrl),
        kind,
        filters,
        onNotification,
        quoteIds,
      );
    };
  }

  private async openSubscription<TPayload>(
    mintUrl: string,
    kind: SubscriptionKind,
    filters: string[],
    onNotification?: SubscriptionCallback<TPayload>,
    watchedQuoteIds?: ReadonlySet<string>,
  ): Promise<{ subId: string; unsubscribe: UnsubscribeHandler }> {
    this.ensureMessageListener(mintUrl);
    const id = this.getNextId(mintUrl);
    const subId = generateSubId();

    const req: WsRequest = {
      jsonrpc: '2.0',
      method: 'subscribe',
      params: { kind, subId, filters },
      id,
    };

    const active: ActiveSubscription<unknown> = {
      subId,
      mintUrl,
      kind,
      filters,
      watchedQuoteIds,
      callbacks: new Set<SubscriptionCallback<unknown>>(),
      lastSignatures: new Map(),
    };
    if (onNotification)
      active.callbacks.add(onNotification as unknown as SubscriptionCallback<unknown>);
    this.subscriptions.set(subId, active);

    // index by mint for reconnect
    let set = this.activeByMint.get(mintUrl);
    if (!set) {
      set = new Set<string>();
      this.activeByMint.set(mintUrl, set);
    }
    set.add(subId);

    // Track pending subscribe by request id so we can handle error responses
    let pendingById = this.pendingSubscribeByMint.get(mintUrl);
    if (!pendingById) {
      pendingById = new Map<number, string>();
      this.pendingSubscribeByMint.set(mintUrl, pendingById);
    }
    pendingById.set(id, subId);

    const t = this.getTransport(mintUrl);
    this.logger?.debug('Sending subscribe request', {
      mintUrl,
      kind,
      subId,
      id,
      filterCount: filters.length,
    });
    t.send(mintUrl, req, watchedQuoteIds);
    this.logger?.info('Subscribed to NUT-17', {
      mintUrl,
      kind,
      subId,
      filterCount: filters.length,
    });

    return {
      subId,
      unsubscribe: async () => {
        if (onNotification) this.removeCallback(subId, onNotification);
        if (active.callbacks.size === 0) await this.unsubscribe(mintUrl, subId);
      },
    };
  }

  addCallback<TPayload = unknown>(subId: string, cb: SubscriptionCallback<TPayload>): void {
    const active = this.subscriptions.get(subId);
    if (!active) throw new Error('Subscription not found');
    active.callbacks.add(cb as unknown as SubscriptionCallback<unknown>);
  }

  removeCallback<TPayload = unknown>(subId: string, cb: SubscriptionCallback<TPayload>): void {
    const active = this.subscriptions.get(subId);
    if (!active) return;
    active.callbacks.delete(cb as unknown as SubscriptionCallback<unknown>);
  }

  async unsubscribe(mintUrl: string, subId: string): Promise<void> {
    mintUrl = normalizeMintUrl(mintUrl);
    const active = this.subscriptions.get(subId);
    if (!active || active.mintUrl !== mintUrl) return;
    this.logger?.debug('SubscriptionManager: unsubscribe called', {
      mintUrl,
      subId,
      hasSubscription: this.subscriptions.has(subId),
      activeForMint: this.activeByMint.get(mintUrl)?.size ?? 0,
    });

    const id = this.getNextId(mintUrl);
    const req: WsRequest = {
      jsonrpc: '2.0',
      method: 'unsubscribe',
      params: { subId },
      id,
    };
    const t = this.getTransport(mintUrl);
    this.logger?.debug('SubscriptionManager: sending unsubscribe to transport', {
      mintUrl,
      subId,
      requestId: id,
    });
    t.send(mintUrl, req);
    this.subscriptions.delete(subId);
    const set = this.activeByMint.get(mintUrl);
    set?.delete(subId);
    this.logger?.info('Unsubscribed from NUT-17', {
      mintUrl,
      subId,
      remainingSubscriptions: this.subscriptions.size,
      remainingActiveForMint: set?.size ?? 0,
    });
  }

  closeAll(): void {
    this.closeGeneration++;
    // Close all transports
    const seen = new Set<RealTimeTransport>();
    for (const t of this.transportByMint.values()) {
      if (seen.has(t)) continue;
      seen.add(t);
      t.closeAll();
    }
    this.subscriptions.clear();
    this.activeByMint.clear();
    this.pendingSubscribeByMint.clear();
    const injectedTransport = this.transportByMint.get('*');
    this.transportByMint.clear();
    if (injectedTransport) {
      this.transportByMint.set('*', injectedTransport);
    }
    this.nextIdByMint.clear();
    this.messageHandlerByMint.clear();
    this.openHandlerByMint.clear();
  }

  closeMint(mintUrl: string): void {
    mintUrl = normalizeMintUrl(mintUrl);
    this.logger?.info('Closing all subscriptions for mint', { mintUrl });

    // Get all subscriptions for this mint
    const subIds = this.activeByMint.get(mintUrl);
    if (subIds) {
      for (const subId of subIds) {
        this.subscriptions.delete(subId);
      }
    }

    // Clear all tracking state for this mint
    this.activeByMint.delete(mintUrl);
    this.pendingSubscribeByMint.delete(mintUrl);
    this.nextIdByMint.delete(mintUrl);
    this.messageHandlerByMint.delete(mintUrl);
    this.openHandlerByMint.delete(mintUrl);

    // Close transport for this mint
    const transport = this.transportByMint.get('*') ?? this.transportByMint.get(mintUrl);
    if (transport) {
      transport.closeMint(mintUrl);
      this.transportByMint.delete(mintUrl);
    }

    this.logger?.info('SubscriptionManager closed mint', { mintUrl });
  }

  private reSubscribeMint(mintUrl: string): void {
    const set = this.activeByMint.get(mintUrl);
    if (!set || set.size === 0) return;
    // Replay only the current members of a watcher-owned batch.
    for (const subId of set) {
      const active = this.subscriptions.get(subId);
      if (!active) continue;
      const filters = active.watchedQuoteIds ? [...active.watchedQuoteIds] : active.filters;
      if (!filters.length) continue;
      const id = this.getNextId(mintUrl);
      const req: WsRequest = {
        jsonrpc: '2.0',
        method: 'subscribe',
        params: { kind: active.kind, subId: active.subId, filters },
        id,
      };
      // Track pending subscribe by id to catch errors
      let pendingById = this.pendingSubscribeByMint.get(mintUrl);
      if (!pendingById) {
        pendingById = new Map<number, string>();
        this.pendingSubscribeByMint.set(mintUrl, pendingById);
      }
      pendingById.set(id, subId);
      const t = this.getTransport(mintUrl);
      t.send(mintUrl, req);
      this.logger?.info('Re-subscribed to NUT-17 after reconnect', {
        mintUrl,
        kind: active.kind,
        subId: active.subId,
        filterCount: filters.length,
      });
    }
  }

  /**
   * Initiate transport repair for current interests, coalescing overlapping calls.
   * Completion is local only: connectivity, catch-up and callback completion are not awaited.
   * Owners and registrations are retained; no discovery or operation recovery is performed.
   */
  ensureSubscriptions(): Promise<void> {
    if (this.repair) return this.repair;
    const generation = this.closeGeneration;
    this.repair = Promise.resolve()
      .then(() => {
        if (generation !== this.closeGeneration) return;
        this.pendingSubscribeByMint.clear();
        // A previous delivery may have failed downstream. Allow repair to replay evidence.
        for (const active of this.subscriptions.values()) active.lastSignatures.clear();
        const transports = new Set<RealTimeTransport>();
        for (const [mintUrl, interests] of this.activeByMint) {
          if (interests.size > 0) transports.add(this.getTransport(mintUrl));
        }
        for (const transport of transports) transport.ensure();
      })
      .finally(() => {
        this.repair = undefined;
      });
    return this.repair;
  }
}
