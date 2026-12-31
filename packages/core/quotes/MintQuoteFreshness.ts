import { mintQuoteToMethodSnapshot, type MintQuote } from '../models/MintQuote.ts';
import type { QuoteIdentity } from '../models/QuoteIdentity.ts';
import type { MintMethodQuoteSnapshot } from '../operations/mint/MintMethodHandler.ts';
import { normalizeMintUrl } from '../utils.ts';
import { matchesMintQuoteIdentity } from './MintQuoteObservation.ts';

const FRESHNESS_MS = 30_000;

interface MintQuoteObservationTime {
  order: number;
  receivedAt: number;
  source: 'http' | 'websocket';
}

interface Entry {
  order: number;
  /** Dispatch order of the last invalidation, including when the verification itself expires. */
  generation: number;
  verification?: { at: number; snapshot: MintMethodQuoteSnapshot };
}

function key({ mintUrl, quoteId }: QuoteIdentity): string {
  return JSON.stringify([normalizeMintUrl(mintUrl), quoteId]);
}

/** Session-local evidence for skipping a poll. Only a matching canonical row can use it. */
export class MintQuoteFreshness {
  private readonly entries = new Map<string, Entry>();
  private readonly admissionPolls = new Map<string, Promise<MintQuote>>();
  private readonly polls = new WeakMap<MintMethodQuoteSnapshot, MintQuoteObservationTime>();
  private order = 0;
  private nextCleanup = 0;
  private disposed = false;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Order by dispatch, even if several requests and a settlement share a clock tick. */
  begin(): number {
    return ++this.order;
  }

  received(order: number): MintQuoteObservationTime {
    return { order, receivedAt: this.now(), source: 'http' };
  }

  /** Carry dispatch and receipt times across handlers without modifying shared, frozen snapshots. */
  beginPoll(): (snapshot: MintMethodQuoteSnapshot) => void {
    const order = this.begin();
    return (snapshot) => this.polls.set(snapshot, this.received(order));
  }

  /** A delayed WebSocket frame cannot satisfy a cold start or a post-settlement check. */
  observationFor(
    quote: MintQuote,
    snapshot: MintMethodQuoteSnapshot,
    watched: boolean,
  ): MintQuoteObservationTime | undefined {
    if (!quote.reusable) return;
    const poll = this.polls.get(snapshot);
    if (poll || !watched) return poll;
    const entry = this.entries.get(key(quote));
    if (!entry || entry.order === entry.generation) return;
    return { order: this.begin(), receivedAt: this.now(), source: 'websocket' };
  }

  generation(ref: QuoteIdentity): number {
    return this.entries.get(key(ref))?.generation ?? 0;
  }

  record(quote: MintQuote, { order, receivedAt }: MintQuoteObservationTime): void {
    if (this.disposed || !quote.reusable) return;
    const id = key(quote);
    const previous = this.entries.get(id);
    if (previous && previous.order >= order) return;
    // Drop old snapshots even for quotes never drawn again. Ordering and WebSocket eligibility
    // must survive expiry, so a delayed reply cannot undo settlement or a more recent poll.
    if (receivedAt >= this.nextCleanup) {
      for (const entry of this.entries.values()) {
        if (entry.verification && receivedAt - entry.verification.at >= FRESHNESS_MS)
          entry.verification = undefined;
      }
      this.nextCleanup = receivedAt + FRESHNESS_MS;
    }
    this.entries.set(id, {
      order,
      generation: previous?.generation ?? 0,
      verification: { at: receivedAt, snapshot: mintQuoteToMethodSnapshot(quote) },
    });
  }

  invalidate(ref: QuoteIdentity): void {
    if (this.disposed) return;
    const id = key(ref);
    const order = this.begin();
    this.entries.set(id, { order, generation: order });
    this.admissionPolls.delete(id);
  }

  dispose(): void {
    this.disposed = true;
    this.entries.clear();
    this.admissionPolls.clear();
  }

  /** Only preparations join one another. Explicit checks and execution always poll independently. */
  async forAdmission(quote: MintQuote, refresh: () => Promise<MintQuote>): Promise<MintQuote> {
    if (this.disposed) throw new Error('Mint quote verification is disposed');
    if (this.isFresh(quote)) return quote;
    const id = key(quote);
    const pending = this.admissionPolls.get(id);
    if (pending) return pending;
    const poll = refresh();
    this.admissionPolls.set(id, poll);
    try {
      return await poll;
    } finally {
      if (this.admissionPolls.get(id) === poll) this.admissionPolls.delete(id);
    }
  }

  isFresh(quote: MintQuote): boolean {
    const entry = this.entries.get(key(quote));
    if (!entry?.verification) return false;
    const age = this.now() - entry.verification.at;
    if (!(age >= 0 && age < FRESHNESS_MS)) {
      entry.verification = undefined;
      return false;
    }
    const { snapshot } = entry.verification;
    return (
      quote.method === snapshot.method &&
      matchesMintQuoteIdentity(quote, snapshot) &&
      quote.amountPaid.equals(snapshot.amount_paid) &&
      quote.amountIssued.equals(snapshot.amount_issued)
    );
  }
}
