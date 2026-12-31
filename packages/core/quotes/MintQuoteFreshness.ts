import type { MintQuote } from '../models/MintQuote.ts';
import type { QuoteIdentity } from '../models/QuoteIdentity.ts';
import type { MintMethodQuoteSnapshot } from '../operations/mint/MintMethodHandler.ts';
import { normalizeMintUrl } from '../utils.ts';
import { matchesMintQuoteIdentity, sameMintQuoteAccounting } from './MintQuoteObservation.ts';

export interface MintQuoteVerificationTime {
  order: number;
  at: number;
  websocket?: boolean;
}

interface Entry {
  order: number;
  verified?: { at: number; snapshot: MintQuote };
  pending?: Promise<MintQuote>;
}

function key({ mintUrl, quoteId }: QuoteIdentity): string {
  return JSON.stringify([normalizeMintUrl(mintUrl), quoteId]);
}

/** One session's evidence for skipping a poll. Accounting always comes from the canonical row. */
export class MintQuoteFreshness {
  private readonly entries = new Map<string, Entry>();
  private readonly polls = new WeakMap<MintMethodQuoteSnapshot, MintQuoteVerificationTime>();
  private order = 0;
  private disposed = false;

  constructor(
    private readonly refresh: (quote: MintQuote) => Promise<MintQuote>,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Capture dispatch order now and elapsed time on receipt. Queued, frozen snapshots carry neither. */
  beginPoll() {
    const order = ++this.order;
    return (snapshot?: MintMethodQuoteSnapshot) => {
      const time = { order, at: this.now() };
      if (snapshot) this.polls.set(snapshot, time);
      return time;
    };
  }

  /** A WebSocket frame can advance an HTTP baseline, never establish one after settlement. */
  snapshotTime(
    quote: MintQuote,
    snapshot: MintMethodQuoteSnapshot,
    watched = false,
  ): MintQuoteVerificationTime | undefined {
    if (!quote.reusable) return;
    const poll = this.polls.get(snapshot);
    if (poll) return poll;
    if (watched && this.entries.get(key(quote))?.verified)
      return { order: ++this.order, at: this.now(), websocket: true };
  }

  markVerified(
    quote: MintQuote,
    previous: MintQuote | null,
    observation: MintQuoteVerificationTime,
  ): void {
    if (this.disposed || !quote.reusable) return;
    if (observation.websocket && (!previous || sameMintQuoteAccounting(quote, previous))) return;
    const id = key(quote);
    const entry = this.entries.get(id) ?? { order: 0 };
    if (observation.order <= entry.order) return;
    entry.order = observation.order;
    entry.verified = { at: observation.at, snapshot: { ...quote } };
    this.entries.set(id, entry);
  }

  invalidate(ref: QuoteIdentity): void {
    // Drop the pending request too. Its eventual response predates this barrier.
    if (!this.disposed) this.entries.set(key(ref), { order: ++this.order });
  }

  dispose(): void {
    this.disposed = true;
    this.entries.clear();
  }

  /** Only preparations join one another. Execution and explicit checks always poll independently. */
  async ensureFresh(quote: MintQuote): Promise<MintQuote> {
    if (this.disposed) throw new Error('Mint quote verification is disposed');
    if (this.isFresh(quote)) return quote;
    const id = key(quote);
    const entry = this.entries.get(id) ?? { order: 0 };
    this.entries.set(id, entry);
    return (entry.pending ??= this.refresh(quote).finally(() => {
      entry.pending = undefined;
    }));
  }

  isFresh(quote: MintQuote): boolean {
    if (!quote.reusable) return true;
    const verified = this.entries.get(key(quote))?.verified;
    if (!verified) return false;
    const { at, snapshot } = verified;
    const age = this.now() - at;
    return (
      age >= 0 &&
      age < 30_000 &&
      matchesMintQuoteIdentity(quote, snapshot) &&
      sameMintQuoteAccounting(quote, snapshot)
    );
  }
}
