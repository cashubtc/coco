import type { Logger } from '../logging/Logger.ts';
import type { MintQuote } from '../models/MintQuote.ts';
import { mintQuoteToMethodSnapshot } from '../models/MintQuote.ts';
import type { MintQuotePollingOperation } from '../quotes/MintQuotePolling.ts';
import type { MintAdapter } from './MintAdapter.ts';
import {
  mintQuoteMethodForKind,
  type QuoteSubscriptionKind,
  type SubscriptionKind,
} from './SubscriptionProtocol.ts';

type QuotePollTask = {
  kind: QuoteSubscriptionKind;
  subId: string;
  filter: string;
};

type PollTask = { kind: 'proof_state' } | QuotePollTask;

export interface MintPollerObservationMeta {
  /** Present when MintQuotePollingOperation already persisted the canonical quote. */
  persistedQuote?: MintQuote;
}

export interface MintPollerOptions {
  intervalMs: number;
}

export interface MintPollerCallbacks {
  onObservation: (subId: string, payload: unknown, meta?: MintPollerObservationMeta) => void;
  onIdle?: () => void;
}

/**
 * Single-mint HTTP polling scheduler.
 *
 * Runs at most one non-overlapping polling turn per mint at the configured cadence,
 * batching compatible mint quotes up to the advertised NUT-29 limit (ADR-0006) and
 * batching proof state checks up to 100 unique Ys round-robin.
 */
export class MintPoller {
  private intervalMs: number;
  private nextAllowedAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private closed = false;
  private queue: PollTask[] = [];
  private hasProofBatchTask = false;

  // Active non-proof subscriptions -> active filters (single source of truth for retirement).
  private readonly activeFiltersBySub = new Map<string, Set<string>>();

  // Round-robin proof state tracking for this mint.
  private readonly proofQueue: string[] = [];
  private readonly proofSet = new Set<string>();
  private readonly yToSubs = new Map<string, Set<string>>();
  private readonly subToYs = new Map<string, Set<string>>();

  constructor(
    private readonly mintUrl: string,
    private readonly mintAdapter: MintAdapter,
    private readonly callbacks: MintPollerCallbacks,
    options: MintPollerOptions,
    private readonly logger?: Logger,
    private readonly mintQuotePolling?: MintQuotePollingOperation,
  ) {
    this.intervalMs = options.intervalMs;
  }

  addSubscription(subId: string, kind: SubscriptionKind, filters: readonly string[]): void {
    if (this.closed || filters.length === 0) return;

    if (kind === 'proof_state') {
      let subYs = this.subToYs.get(subId);
      if (!subYs) {
        subYs = new Set();
        this.subToYs.set(subId, subYs);
      }
      for (const y of filters) {
        subYs.add(y);
        let subs = this.yToSubs.get(y);
        if (!subs) {
          subs = new Set();
          this.yToSubs.set(y, subs);
        }
        subs.add(subId);
        if (!this.proofSet.has(y)) {
          this.proofSet.add(y);
          this.proofQueue.push(y);
        }
      }
      if (!this.hasProofBatchTask) {
        this.queue.push({ kind: 'proof_state' });
        this.hasProofBatchTask = true;
      }
    } else {
      let activeFilters = this.activeFiltersBySub.get(subId);
      if (!activeFilters) {
        activeFilters = new Set();
        this.activeFiltersBySub.set(subId, activeFilters);
      }
      for (const filter of filters) {
        if (activeFilters.has(filter)) continue;
        activeFilters.add(filter);
        this.queue.push({ subId, kind, filter });
      }
    }

    void this.maybeRun();
  }

  removeFilter(subId: string, filter: string): void {
    const activeFilters = this.activeFiltersBySub.get(subId);
    if (activeFilters) {
      if (activeFilters.delete(filter)) {
        if (activeFilters.size === 0) this.activeFiltersBySub.delete(subId);
        this.queue = this.queue.filter(
          (task) => task.kind === 'proof_state' || task.subId !== subId || task.filter !== filter,
        );
      }
      return;
    }

    const subYs = this.subToYs.get(subId);
    if (!subYs?.delete(filter)) return;
    if (subYs.size === 0) this.subToYs.delete(subId);
    this.detachProofSubscriber(filter, subId);
    this.pruneProofBatchIfEmpty();
  }

  removeSubscription(subId: string): void {
    if (this.activeFiltersBySub.delete(subId)) {
      this.queue = this.queue.filter((task) => task.kind === 'proof_state' || task.subId !== subId);
    }

    const ys = this.subToYs.get(subId);
    if (ys) {
      for (const y of ys) this.detachProofSubscriber(y, subId);
      this.subToYs.delete(subId);
      this.pruneProofBatchIfEmpty();
    }

    if (this.queue.length === 0) this.clearTimer();
  }

  /**
   * Update the polling interval for this mint.
   * When `clampDeadline` is true (e.g. live WS failure), shorten any longer armed wait so
   * fallback polling kicks in within the new interval rather than waiting out the slow timer.
   */
  setInterval(intervalMs: number, options?: { clampDeadline?: boolean }): void {
    this.intervalMs = intervalMs;
    if (options?.clampDeadline && !this.closed && !this.running) {
      const clamped = Date.now() + intervalMs;
      if (this.nextAllowedAt > clamped) {
        this.nextAllowedAt = clamped;
        if (this.timer !== undefined) this.scheduleNext();
      }
    }
  }

  getInterval(): number {
    return this.intervalMs;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Re-arm the schedule, preserving the remaining deadline and any in-flight turn. */
  ensure(): void {
    if (this.closed) return;
    void this.maybeRun();
  }

  close(): void {
    this.closed = true;
    this.clearTimer();
    this.queue = [];
    this.hasProofBatchTask = false;
    this.activeFiltersBySub.clear();
    this.proofQueue.length = 0;
    this.proofSet.clear();
    this.yToSubs.clear();
    this.subToYs.clear();
  }

  private detachProofSubscriber(y: string, subId: string): void {
    const subs = this.yToSubs.get(y);
    if (!subs) return;
    subs.delete(subId);
    if (subs.size === 0) {
      this.yToSubs.delete(y);
      this.proofSet.delete(y);
      const idx = this.proofQueue.indexOf(y);
      if (idx >= 0) this.proofQueue.splice(idx, 1);
    }
  }

  private pruneProofBatchIfEmpty(): void {
    if (this.yToSubs.size === 0 && this.hasProofBatchTask) {
      this.queue = this.queue.filter((task) => task.kind !== 'proof_state');
      this.hasProofBatchTask = false;
    }
  }

  private isTaskActive(task: PollTask): boolean {
    if (this.closed) return false;
    if (task.kind === 'proof_state') return this.hasProofBatchTask && this.yToSubs.size > 0;
    return this.activeFiltersBySub.get(task.subId)?.has(task.filter) === true;
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleNext(): void {
    this.clearTimer();
    if (this.closed || this.running || this.queue.length === 0) return;
    const timer = setTimeout(
      () => {
        if (this.closed || this.timer !== timer) return;
        this.timer = undefined;
        void this.maybeRun();
      },
      Math.max(0, this.nextAllowedAt - Date.now()),
    );
    this.timer = timer;
  }

  private async maybeRun(): Promise<void> {
    if (this.closed || this.running) return;
    this.clearTimer();
    while (this.queue.length > 0 && !this.isTaskActive(this.queue[0]!)) {
      this.queue.shift();
    }
    if (this.queue.length === 0) return;
    if (Date.now() < this.nextAllowedAt) {
      // A timer can wake before the wall-clock deadline; keep queued work scheduled.
      this.scheduleNext();
      return;
    }

    this.running = true;
    const task = this.queue.shift()!;
    let opportunity: PollTask[] = [task];

    try {
      opportunity = await this.selectOpportunity(task);
      // Batch-limit discovery can yield while a subscription retires.
      opportunity = opportunity.filter((candidate) => this.isTaskActive(candidate));
      if (opportunity.length > 0) await this.performOpportunity(opportunity);
      this.requeueOpportunity(opportunity);
    } catch (err) {
      this.logger?.error('Polling task error', { mintUrl: this.mintUrl, err });
      this.requeueOpportunity(opportunity);
    } finally {
      this.nextAllowedAt = Date.now() + this.intervalMs;
      this.running = false;
      this.scheduleNext();
      if (!this.closed && this.queue.length === 0) {
        this.callbacks.onIdle?.();
      }
    }
  }

  private async selectOpportunity(first: PollTask): Promise<PollTask[]> {
    if (first.kind === 'proof_state') return [first];
    const method = mintQuoteMethodForKind(first.kind);
    if (!method || !this.mintQuotePolling) return [first];

    const advertisedLimit = await this.mintQuotePolling.getMintQuotePollingLimit(
      this.mintUrl,
      method,
    );
    const limit = Math.max(1, Math.min(100, Math.floor(advertisedLimit)));
    if (limit === 1) return [first];

    const selected: PollTask[] = [first];
    const selectedQuoteIds = new Set([first.filter]);
    const remaining: PollTask[] = [];
    for (const candidate of this.queue) {
      if (!this.isTaskActive(candidate)) continue;
      if (candidate.kind === 'proof_state' || candidate.kind !== first.kind) {
        remaining.push(candidate);
        continue;
      }
      if (selectedQuoteIds.has(candidate.filter) || selectedQuoteIds.size < limit) {
        selected.push(candidate);
        selectedQuoteIds.add(candidate.filter);
      } else {
        remaining.push(candidate);
      }
    }
    this.queue = remaining;
    return selected;
  }

  private requeueOpportunity(opportunity: PollTask[]): void {
    if (this.closed) return;
    for (const task of opportunity) {
      if (task.kind === 'proof_state') {
        // Removing the last proof interest can retire the in-flight batch sentinel, and a new
        // proof interest may already have queued its replacement before this turn finishes.
        if (
          this.isTaskActive(task) &&
          !this.queue.some((queued) => queued.kind === 'proof_state')
        ) {
          this.queue.push(task);
        }
        continue;
      }
      if (this.isTaskActive(task)) {
        this.queue.push(task);
      }
    }
  }

  private async performOpportunity(opportunity: PollTask[]): Promise<void> {
    const first = opportunity[0]!;
    if (first.kind === 'proof_state') {
      await this.pollProofBatch();
      return;
    }

    const method = mintQuoteMethodForKind(first.kind);
    if (method && this.mintQuotePolling) {
      const quoteTasks = opportunity.filter(
        (task): task is QuotePollTask => task.kind !== 'proof_state',
      );
      const quoteIds = Array.from(new Set(quoteTasks.map((task) => task.filter)));
      const result = await this.mintQuotePolling.checkMintQuotesForPolling(
        method,
        quoteIds.map((quoteId) => ({ mintUrl: this.mintUrl, quoteId })),
      );
      if (this.closed) return;

      const outcomesByQuoteId = new Map(
        result.outcomes.map((outcome) => [outcome.identity.quoteId, outcome]),
      );
      for (const task of quoteTasks) {
        if (!this.isTaskActive(task)) continue;
        const outcome = outcomesByQuoteId.get(task.filter);
        if (outcome?.status !== 'updated' || outcome.quote.method !== method) continue;
        const payload = mintQuoteToMethodSnapshot(outcome.quote);
        this.callbacks.onObservation(task.subId, payload, { persistedQuote: outcome.quote });
      }
      return;
    }

    let payload: unknown;
    switch (first.kind) {
      case 'bolt11_mint_quote':
        payload = await this.mintAdapter.checkMintQuote(this.mintUrl, 'bolt11', first.filter);
        break;
      case 'onchain_mint_quote':
        payload = await this.mintAdapter.checkMintQuote(this.mintUrl, 'onchain', first.filter);
        break;
      case 'bolt12_mint_quote':
        payload = await this.mintAdapter.checkMintQuote(this.mintUrl, 'bolt12', first.filter);
        break;
      case 'bolt11_melt_quote':
        payload = await this.mintAdapter.checkMeltQuote(this.mintUrl, first.filter);
        break;
      case 'bolt12_melt_quote':
        payload = await this.mintAdapter.checkMeltQuoteBolt12(this.mintUrl, first.filter);
        break;
      case 'onchain_melt_quote':
        payload = await this.mintAdapter.checkMeltQuoteOnchain(this.mintUrl, first.filter);
        break;
      default: {
        const exhaustive: never = first;
        throw new Error(`Unsupported polling task: ${String(exhaustive)}`);
      }
    }
    if (!this.isTaskActive(first)) return;
    this.callbacks.onObservation(first.subId, payload);
  }

  private async pollProofBatch(): Promise<void> {
    if (this.proofQueue.length === 0 || this.yToSubs.size === 0) return;

    const selected: string[] = [];
    const selectedSet = new Set<string>();
    let remaining = this.proofQueue.length;
    // Pull up to 100 unique Ys in round robin.
    while (selected.length < 100 && remaining > 0 && this.proofQueue.length > 0) {
      remaining--;
      const y = this.proofQueue.shift()!;
      const subs = this.yToSubs.get(y);
      if (subs && subs.size > 0 && !selectedSet.has(y)) {
        selected.push(y);
        selectedSet.add(y);
        this.proofQueue.push(y); // rotate for fairness
      } else if (subs && subs.size > 0) {
        continue;
      } else {
        this.proofSet.delete(y);
      }
    }
    if (selected.length === 0) return;

    const results = await this.mintAdapter.checkProofStates(this.mintUrl, selected);
    if (this.closed) return;

    for (let i = 0; i < results.length; i++) {
      const payload = results[i] as { Y?: unknown } | undefined;
      const yFromPayload = typeof payload?.Y === 'string' ? payload.Y : undefined;
      const y = yFromPayload ?? selected[i] ?? '';
      if (!y) continue;
      const subs = this.yToSubs.get(y);
      if (!subs) continue;
      for (const subId of subs) {
        this.callbacks.onObservation(subId, payload);
      }
    }
  }
}
