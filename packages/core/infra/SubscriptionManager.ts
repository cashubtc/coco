import { Amount, JSONInt } from '@cashu/cashu-ts';
import type { DefaultSupportedMintQuoteMethod } from '../api/QuoteApi.ts';
import type { Logger } from '../logging/Logger.ts';
import type { MintQuote } from '../models/MintQuote.ts';
import type { MintMethodQuoteSnapshot } from '../operations/mint/MintMethodHandler.ts';
import type { MintQuotePollingOperation } from '../quotes/MintQuotePolling.ts';
import { generateSubId, normalizeMintUrl } from '../utils.ts';
import type { MintAdapter } from './MintAdapter.ts';
import { MintPoller, type MintPollerObservationMeta } from './MintPoller.ts';
import {
  mintQuoteNotificationSignature,
  normalizeMintQuoteNotification,
} from './MintQuoteNotification.ts';
import { MintWsClient, type WebSocketFactory } from './MintWsClient.ts';
import {
  isSupportedSubscriptionKind,
  mintQuoteMethodForKind,
  type SubscriptionKind,
  type UnsubscribeHandler,
} from './SubscriptionProtocol.ts';

export type { UnsubscribeHandler };

export interface SubscriptionDeliveryMeta {
  source: 'ws' | 'poll';
  /** Present when polling through QuoteLifecycle already persisted the canonical quote. */
  persistedQuote?: MintQuote;
  /**
   * Evict this observation's deduplication signature (if still current) so a subsequent poll
   * or notification can retry after a transient downstream processing failure.
   */
  resetDeduplication?: () => void;
}

export type SubscriptionCallback<TPayload = unknown> = (
  payload: TPayload,
  meta?: SubscriptionDeliveryMeta,
) => void | Promise<void>;

export interface SubscriptionHandle {
  subId: string;
  unsubscribe: UnsubscribeHandler;
}

export interface BatchSubscriptionHandle extends SubscriptionHandle {
  /** Retire a single filter from this subscription; unsubscribes once empty. */
  removeFilter(filter: string): Promise<void>;
}

type PayloadForKind<K extends SubscriptionKind> =
  K extends `${infer M extends DefaultSupportedMintQuoteMethod}_mint_quote`
    ? MintMethodQuoteSnapshot<M>
    : unknown;

export interface SubscriptionManagerOptions {
  /** Slow polling interval while WS is connected (default: 20000ms) */
  slowPollingIntervalMs?: number;
  /** Fast polling interval after WS fails or when WS is unavailable (default: 5000ms) */
  fastPollingIntervalMs?: number;
}

export interface SubscriptionManagerDeps {
  mintAdapter: MintAdapter;
  wsFactory?: WebSocketFactory;
  mintQuotePolling?: MintQuotePollingOperation;
  logger?: Logger;
  options?: SubscriptionManagerOptions;
}

interface CallbackRegistration {
  cb?: SubscriptionCallback<unknown>;
  lastSignatures: Map<string, string>;
}

interface ActiveSubscription {
  subId: string;
  mintUrl: string;
  kind: SubscriptionKind;
  filters: Set<string>;
  exclusive: boolean;
  registrations: Set<CallbackRegistration>;
}

function normalizeChangeSignatureEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object') return entry;
  const sig = entry as { id?: unknown; amount?: unknown; C_?: unknown };
  let amount: unknown = sig.amount ?? null;
  if (amount instanceof Amount) {
    amount = amount.toString();
  } else if (typeof amount === 'number' || typeof amount === 'bigint') {
    amount = String(amount);
  }
  return [sig.id ?? null, amount, sig.C_ ?? null];
}

function meltQuoteObservationSignature(
  kind: SubscriptionKind,
  observation: {
    state?: unknown;
    expiry?: unknown;
    payment_preimage?: unknown;
    outpoint?: unknown;
    change?: unknown;
  },
  now: number,
): string {
  const expiry = typeof observation.expiry === 'number' ? observation.expiry || null : null;
  const expired = expiry !== null && expiry * 1000 <= now;
  const settlement =
    kind === 'onchain_melt_quote'
      ? (observation.outpoint ?? null)
      : (observation.payment_preimage ?? null);
  const change = Array.isArray(observation.change)
    ? observation.change.map(normalizeChangeSignatureEntry)
    : null;
  return JSONInt.stringify([observation.state, expiry, expired, settlement, change]) ?? '';
}

function dedupeFilters(filters: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const filter of filters) {
    if (!seen.has(filter)) {
      seen.add(filter);
      unique.push(filter);
    }
  }
  return unique;
}

function sortedFilterKey(filters: Iterable<string>): string {
  return JSON.stringify([...filters].sort());
}

/**
 * Per-mint transport coordinator pairing an optional NUT-17 WebSocket client with an HTTP poller.
 *
 * - WebSocket is primary when available; opening slows polling to `slowPollingIntervalMs` and
 *   replays current logical subscriptions.
 * - HTTP polling runs at `fastPollingIntervalMs` until WS opens or after WS fails/errors.
 * - Observations from both paths are normalized and deduplicated before invoking callbacks.
 */
class MintSubscriptionChannel {
  readonly ws?: MintWsClient;
  readonly poller: MintPoller;
  readonly subscriptions = new Map<string, ActiveSubscription>();

  constructor(
    readonly mintUrl: string,
    private readonly deps: {
      mintAdapter: MintAdapter;
      wsFactory?: WebSocketFactory;
      mintQuotePolling?: MintQuotePollingOperation;
      options: Required<SubscriptionManagerOptions>;
      logger?: Logger;
      onEmptyIdle: () => void;
    },
  ) {
    this.poller = new MintPoller(
      mintUrl,
      deps.mintAdapter,
      {
        onObservation: (subId, payload, meta) => {
          this.handleObservation(subId, payload, 'poll', meta);
        },
        onIdle: () => {
          if (this.subscriptions.size === 0) deps.onEmptyIdle();
        },
      },
      { intervalMs: deps.options.fastPollingIntervalMs },
      deps.logger,
      deps.mintQuotePolling,
    );

    if (deps.wsFactory) {
      this.ws = new MintWsClient(
        mintUrl,
        deps.wsFactory,
        {
          onOpen: () => {
            this.poller.setInterval(deps.options.slowPollingIntervalMs);
            this.reSubscribeAll();
          },
          onCloseOrError: () => {
            this.poller.setInterval(deps.options.fastPollingIntervalMs, { clampDeadline: true });
          },
          onNotification: (subId, payload) => {
            this.handleObservation(subId, payload, 'ws');
          },
        },
        deps.logger,
      );
      this.ws.connect();
    }
  }

  addSubscription(active: ActiveSubscription): void {
    this.subscriptions.set(active.subId, active);
    this.ws?.connect();
    const filters = [...active.filters];
    this.ws?.subscribe(active.subId, active.kind, filters);
    this.poller.addSubscription(active.subId, active.kind, filters);
  }

  removeFilter(subId: string, filter: string): boolean {
    const active = this.subscriptions.get(subId);
    if (!active) return false;
    if (active.filters.delete(filter)) {
      for (const reg of active.registrations) {
        reg.lastSignatures.delete(filter);
      }
      this.poller.removeFilter(subId, filter);
    }
    return active.filters.size === 0;
  }

  removeSubscription(subId: string): boolean {
    if (!this.subscriptions.delete(subId)) return false;
    this.ws?.unsubscribe(subId);
    this.poller.removeSubscription(subId);
    return true;
  }

  repair(): void {
    if (this.subscriptions.size === 0) return;
    // A previous delivery may have failed downstream; allow repair to replay evidence.
    for (const active of this.subscriptions.values()) {
      for (const reg of active.registrations) {
        reg.lastSignatures.clear();
      }
    }
    if (this.ws) {
      // Preserve any remaining polling deadline across proactive repair; switching back to
      // slow polling happens once the replacement socket opens.
      this.poller.setInterval(this.deps.options.fastPollingIntervalMs);
      this.ws.repair();
    }
    this.poller.ensure();
  }

  close(): void {
    this.ws?.close();
    this.poller.close();
    this.subscriptions.clear();
  }

  private reSubscribeAll(): void {
    if (!this.ws) return;
    for (const active of this.subscriptions.values()) {
      const filters = [...active.filters];
      if (filters.length === 0) continue;
      this.ws.subscribe(active.subId, active.kind, filters);
      this.deps.logger?.info('Re-subscribed to NUT-17 after reconnect', {
        mintUrl: this.mintUrl,
        kind: active.kind,
        subId: active.subId,
        filterCount: filters.length,
      });
    }
  }

  private handleObservation(
    subId: string,
    payload: unknown,
    source: 'ws' | 'poll',
    pollMeta?: MintPollerObservationMeta,
  ): void {
    const active = this.subscriptions.get(subId);
    if (!active) return;

    let deliveredPayload = payload;
    let dedupKey: string | undefined;
    let dedupSignature: string | undefined;
    const mintMethod = mintQuoteMethodForKind(active.kind);
    if (mintMethod) {
      const quote =
        source === 'poll'
          ? (payload as MintMethodQuoteSnapshot<DefaultSupportedMintQuoteMethod>)
          : normalizeMintQuoteNotification(mintMethod, payload);
      if (!quote || quote.method !== mintMethod || !active.filters.has(quote.quote)) return;
      dedupKey = quote.quote;
      dedupSignature = mintQuoteNotificationSignature(quote);
      deliveredPayload = quote;
    } else if (payload && typeof payload === 'object') {
      if (active.kind === 'proof_state') {
        const observation = payload as { Y?: unknown; state?: unknown; witness?: unknown };
        const key = typeof observation.Y === 'string' ? observation.Y : '';
        if (key && !active.filters.has(key)) return;
        if (observation.state !== undefined) {
          dedupKey = key;
          dedupSignature = JSONInt.stringify([observation.state, observation.witness ?? null]);
        }
      } else {
        const observation = payload as {
          quote?: unknown;
          state?: unknown;
          expiry?: unknown;
          payment_preimage?: unknown;
          outpoint?: unknown;
          change?: unknown;
        };
        const key = typeof observation.quote === 'string' ? observation.quote : '';
        if (key && !active.filters.has(key)) return;
        if (observation.state !== undefined) {
          dedupKey = key;
          dedupSignature = meltQuoteObservationSignature(active.kind, observation, Date.now());
        }
      }
    }

    for (const reg of [...active.registrations]) {
      if (!reg.cb) continue;
      let resetDeduplication: (() => void) | undefined;
      if (dedupKey !== undefined && dedupSignature !== undefined) {
        if (reg.lastSignatures.get(dedupKey) === dedupSignature) continue;
        const key = dedupKey;
        const signature = dedupSignature;
        reg.lastSignatures.set(key, signature);
        resetDeduplication = () => {
          if (reg.lastSignatures.get(key) === signature) {
            reg.lastSignatures.delete(key);
          }
        };
      }

      const meta: SubscriptionDeliveryMeta = {
        source,
        ...(pollMeta?.persistedQuote ? { persistedQuote: pollMeta.persistedQuote } : {}),
        ...(resetDeduplication ? { resetDeduplication } : {}),
      };
      try {
        Promise.resolve(reg.cb(deliveredPayload, meta)).catch((err) => {
          resetDeduplication?.();
          this.deps.logger?.error('Subscription callback error', {
            mintUrl: this.mintUrl,
            subId,
            err,
          });
        });
      } catch (err) {
        resetDeduplication?.();
        this.deps.logger?.error('Subscription callback error', {
          mintUrl: this.mintUrl,
          subId,
          err,
        });
      }
    }
  }
}

export class SubscriptionManager {
  private readonly channels = new Map<string, MintSubscriptionChannel>();
  private readonly mintAdapter: MintAdapter;
  private readonly wsFactory?: WebSocketFactory;
  private readonly mintQuotePolling?: MintQuotePollingOperation;
  private readonly logger?: Logger;
  private readonly options: Required<SubscriptionManagerOptions>;
  private repair?: Promise<void>;
  private closeGeneration = 0;
  private disposed = false;

  constructor(deps: SubscriptionManagerDeps) {
    this.mintAdapter = deps.mintAdapter;
    this.wsFactory = deps.wsFactory;
    this.mintQuotePolling = deps.mintQuotePolling;
    this.logger = deps.logger;
    this.options = {
      slowPollingIntervalMs: deps.options?.slowPollingIntervalMs ?? 20000,
      fastPollingIntervalMs: deps.options?.fastPollingIntervalMs ?? 5000,
    };
  }

  /** Mint quote callbacks receive normalized accounting over both WebSocket and polling. */
  async subscribe<TPayload = unknown, K extends SubscriptionKind = SubscriptionKind>(
    mintUrl: string,
    kind: K,
    filters: string[],
    onNotification?: SubscriptionCallback<TPayload & PayloadForKind<K>>,
  ): Promise<SubscriptionHandle> {
    this.assertNotDisposed();
    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    const uniqueFilters = this.validateSubscriptionRequest(kind, filters);
    const targetKey = sortedFilterKey(uniqueFilters);

    const channel = this.channels.get(normalizedMintUrl);
    if (channel) {
      for (const existing of channel.subscriptions.values()) {
        if (
          !existing.exclusive &&
          existing.kind === kind &&
          sortedFilterKey(existing.filters) === targetKey
        ) {
          const cb = onNotification as unknown as SubscriptionCallback<unknown> | undefined;
          const registration: CallbackRegistration = {
            cb,
            lastSignatures: new Map(),
          };
          existing.registrations.add(registration);
          if (cb) {
            this.logger?.debug('Reusing existing subscription', {
              mintUrl: normalizedMintUrl,
              kind,
              subId: existing.subId,
              filterCount: uniqueFilters.length,
            });
          }
          return {
            subId: existing.subId,
            unsubscribe: async () => {
              existing.registrations.delete(registration);
              if (existing.registrations.size === 0) {
                await this.unsubscribe(normalizedMintUrl, existing.subId);
              }
            },
          };
        }
      }
    }

    return this.openSubscription(normalizedMintUrl, kind, uniqueFilters, onNotification, false);
  }

  /**
   * Subscribe to a batch of filters that can retire individually via `removeFilter()`.
   * Single-filter batches reuse standard shared subscriptions; multi-filter batches are
   * exclusive so shrinking them never disturbs sibling callers.
   */
  async subscribeBatch<TPayload = unknown, K extends SubscriptionKind = SubscriptionKind>(
    mintUrl: string,
    kind: K,
    filters: readonly string[],
    onNotification?: SubscriptionCallback<TPayload & PayloadForKind<K>>,
  ): Promise<BatchSubscriptionHandle> {
    this.assertNotDisposed();
    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    const uniqueFilters = this.validateSubscriptionRequest(kind, filters);

    if (uniqueFilters.length === 1) {
      const onlyFilter = uniqueFilters[0]!;
      const handle = await this.subscribe(normalizedMintUrl, kind, uniqueFilters, onNotification);
      let unsubscribing: Promise<void> | undefined;
      const unsubscribeOnce = () => (unsubscribing ??= Promise.resolve().then(handle.unsubscribe));
      return {
        subId: handle.subId,
        unsubscribe: unsubscribeOnce,
        removeFilter: async (filter: string) => {
          if (filter === onlyFilter) await unsubscribeOnce();
        },
      };
    }

    const handle = this.openSubscription(
      normalizedMintUrl,
      kind,
      uniqueFilters,
      onNotification,
      true,
    );
    let unsubscribing: Promise<void> | undefined;
    const unsubscribeOnce = () => (unsubscribing ??= Promise.resolve().then(handle.unsubscribe));
    return {
      subId: handle.subId,
      unsubscribe: unsubscribeOnce,
      removeFilter: async (filter: string) => {
        const channel = this.channels.get(normalizedMintUrl);
        if (!channel) return;
        if (channel.removeFilter(handle.subId, filter)) {
          await unsubscribeOnce();
        }
      },
    };
  }

  async unsubscribe(mintUrl: string, subId: string): Promise<void> {
    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    const channel = this.channels.get(normalizedMintUrl);
    if (!channel || !channel.removeSubscription(subId)) return;

    this.logger?.info('Unsubscribed from NUT-17', {
      mintUrl: normalizedMintUrl,
      subId,
      remainingActiveForMint: channel.subscriptions.size,
    });

    if (channel.subscriptions.size === 0) {
      if (channel.poller.isRunning()) {
        // Keep the poller fence alive while an in-flight HTTP request completes so a new
        // subscription on the same mint cannot overlap it; close the idle socket immediately
        // and reset polling to the fast cadence until a replacement socket opens.
        channel.poller.setInterval(this.options.fastPollingIntervalMs);
        channel.ws?.disconnect();
      } else {
        channel.close();
        this.channels.delete(normalizedMintUrl);
      }
    }
  }

  closeMint(mintUrl: string): void {
    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    const channel = this.channels.get(normalizedMintUrl);
    if (!channel) return;
    this.logger?.info('Closing all subscriptions for mint', { mintUrl: normalizedMintUrl });
    channel.close();
    this.channels.delete(normalizedMintUrl);
    this.logger?.info('SubscriptionManager closed mint', { mintUrl: normalizedMintUrl });
  }

  closeAll(): void {
    this.closeGeneration++;
    for (const channel of this.channels.values()) {
      channel.close();
    }
    this.channels.clear();
  }

  /** Permanently close all subscriptions and prevent any new ones from opening. */
  dispose(): void {
    this.disposed = true;
    this.closeAll();
  }

  /**
   * Initiate transport repair for current interests, coalescing overlapping calls.
   * Completion is local only: connectivity, catch-up and callback completion are not awaited.
   * Owners and registrations are retained; no discovery or operation recovery is performed.
   */
  ensureSubscriptions(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.repair) return this.repair;
    const generation = this.closeGeneration;
    this.repair = Promise.resolve()
      .then(() => {
        if (this.disposed || generation !== this.closeGeneration) return;
        for (const channel of this.channels.values()) {
          channel.repair();
        }
      })
      .finally(() => {
        this.repair = undefined;
      });
    return this.repair;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('SubscriptionManager is disposed');
    }
  }

  private validateSubscriptionRequest(
    kind: SubscriptionKind,
    filters: readonly string[],
  ): string[] {
    if (!isSupportedSubscriptionKind(kind)) {
      throw new Error(`Unsupported subscription kind: ${String(kind)}`);
    }
    const uniqueFilters = dedupeFilters(filters);
    if (uniqueFilters.length === 0) {
      throw new Error('filters must be a non-empty array');
    }
    return uniqueFilters;
  }

  private getOrCreateChannel(mintUrl: string): MintSubscriptionChannel {
    const existing = this.channels.get(mintUrl);
    if (existing) return existing;
    const created = new MintSubscriptionChannel(mintUrl, {
      mintAdapter: this.mintAdapter,
      wsFactory: this.wsFactory,
      mintQuotePolling: this.mintQuotePolling,
      options: this.options,
      logger: this.logger,
      onEmptyIdle: () => {
        if (this.channels.get(mintUrl) === created && created.subscriptions.size === 0) {
          created.close();
          this.channels.delete(mintUrl);
        }
      },
    });
    this.channels.set(mintUrl, created);
    return created;
  }

  private openSubscription<TPayload>(
    mintUrl: string,
    kind: SubscriptionKind,
    filters: string[],
    onNotification: SubscriptionCallback<TPayload> | undefined,
    exclusive: boolean,
  ): SubscriptionHandle {
    const subId = generateSubId();
    const cb = onNotification as unknown as SubscriptionCallback<unknown> | undefined;
    const registration: CallbackRegistration = {
      cb,
      lastSignatures: new Map(),
    };
    const active: ActiveSubscription = {
      subId,
      mintUrl,
      kind,
      filters: new Set(filters),
      exclusive,
      registrations: new Set([registration]),
    };

    const channel = this.getOrCreateChannel(mintUrl);
    this.logger?.debug('Sending subscribe request', {
      mintUrl,
      kind,
      subId,
      filterCount: filters.length,
    });
    channel.addSubscription(active);
    this.logger?.info('Subscribed to NUT-17', {
      mintUrl,
      kind,
      subId,
      filterCount: filters.length,
    });

    return {
      subId,
      unsubscribe: async () => {
        active.registrations.delete(registration);
        if (active.registrations.size === 0) {
          await this.unsubscribe(mintUrl, subId);
        }
      },
    };
  }
}
