import { normalizeUnit } from '../amounts.ts';
import { normalizeMintUrl } from '../utils.ts';
import {
  deriveBolt11MintQuoteState,
  isStatefulMintQuote,
  type MintQuote,
} from '../models/MintQuote';
import { hasSameMintQuoteOwnership } from './MintQuoteOwnership.ts';

export type MintQuoteObservationDisposition =
  | 'accepted-meaningful-change'
  | 'accepted-freshness-only'
  | 'ignored-stale'
  | 'ignored-conflicting-accounting'
  | 'ignored-invalid-background'
  | 'ignored-unchanged';

export interface MintQuoteObservationResolution {
  resolvedQuote: MintQuote;
  disposition: MintQuoteObservationDisposition;
}

/** Compare the normalized request and its lock independently of payment and expiry. */
export function matchesMintQuoteIdentity(existing: MintQuote, incoming: MintQuote): boolean {
  return (
    existing.method === incoming.method &&
    existing.quoteId === incoming.quoteId &&
    normalizeMintUrl(existing.mintUrl) === normalizeMintUrl(incoming.mintUrl) &&
    existing.request === incoming.request &&
    existing.unit === normalizeUnit(incoming.unit) &&
    hasSameMintQuoteOwnership(existing.method, existing.pubkey, incoming.pubkey) &&
    (existing.amount === undefined
      ? incoming.amount === undefined
      : incoming.amount !== undefined && existing.amount.equals(incoming.amount))
  );
}

export function sameMintQuoteAccounting(left: MintQuote, right: MintQuote): boolean {
  return left.amountPaid.equals(right.amountPaid) && left.amountIssued.equals(right.amountIssued);
}

function withCanonicalCompatibilityProjection(quote: MintQuote): MintQuote {
  if (!isStatefulMintQuote(quote)) return quote;
  return {
    ...quote,
    state: deriveBolt11MintQuoteState(quote.amountPaid, quote.amountIssued),
  };
}

function hasAccountingComponentDecrease(existing: MintQuote, incoming: MintQuote): boolean {
  return (
    incoming.amountPaid.lessThan(existing.amountPaid) ||
    incoming.amountIssued.lessThan(existing.amountIssued)
  );
}

/** Resolves one canonical Mint Quote Observation without performing lifecycle side effects. */
export function resolveMintQuoteObservation(
  existing: MintQuote | null,
  incoming: MintQuote,
): MintQuoteObservationResolution {
  if (incoming.amountIssued.greaterThan(incoming.amountPaid)) {
    return {
      resolvedQuote: existing ?? withCanonicalCompatibilityProjection(incoming),
      disposition: 'ignored-invalid-background',
    };
  }

  if (!existing || existing.method !== incoming.method || existing.quoteId !== incoming.quoteId) {
    return {
      resolvedQuote: withCanonicalCompatibilityProjection(incoming),
      disposition: 'accepted-meaningful-change',
    };
  }

  if (
    existing.remoteUpdatedAt !== null &&
    incoming.remoteUpdatedAt !== null &&
    incoming.remoteUpdatedAt < existing.remoteUpdatedAt
  ) {
    return {
      resolvedQuote: existing,
      disposition: 'ignored-stale',
    };
  }

  if (
    existing.remoteUpdatedAt !== null &&
    incoming.remoteUpdatedAt !== null &&
    incoming.remoteUpdatedAt === existing.remoteUpdatedAt &&
    !sameMintQuoteAccounting(existing, incoming)
  ) {
    return {
      resolvedQuote: existing,
      disposition: 'ignored-conflicting-accounting',
    };
  }

  // Once BOLT11 accounting has remote ordering, an unversioned compatibility observation
  // must not replace it. Legacy `state` remains a projection rather than an authority.
  if (
    isStatefulMintQuote(existing) &&
    isStatefulMintQuote(incoming) &&
    existing.remoteUpdatedAt !== null &&
    incoming.remoteUpdatedAt === null
  ) {
    return {
      resolvedQuote: existing,
      disposition: 'ignored-stale',
    };
  }

  if (hasAccountingComponentDecrease(existing, incoming)) {
    return {
      resolvedQuote: existing,
      disposition: 'ignored-stale',
    };
  }

  if (existing.remoteUpdatedAt === null || incoming.remoteUpdatedAt === null) {
    // Regressions were rejected above. An unversioned repeat confirms accounting without a write.
    if (sameMintQuoteAccounting(existing, incoming))
      return {
        resolvedQuote: existing,
        disposition: existing.reusable ? 'ignored-unchanged' : 'ignored-stale',
      };
  }

  const resolvedQuote = withCanonicalCompatibilityProjection(
    existing.remoteUpdatedAt !== null && incoming.remoteUpdatedAt === null
      ? { ...incoming, remoteUpdatedAt: existing.remoteUpdatedAt }
      : incoming,
  );
  if (
    !matchesMintQuoteIdentity(existing, resolvedQuote) ||
    !sameMintQuoteAccounting(existing, resolvedQuote) ||
    (existing.expiry || null) !== (resolvedQuote.expiry || null)
  ) {
    return { resolvedQuote, disposition: 'accepted-meaningful-change' };
  }
  if (existing.remoteUpdatedAt === resolvedQuote.remoteUpdatedAt) {
    return { resolvedQuote: existing, disposition: 'ignored-unchanged' };
  }
  return { resolvedQuote, disposition: 'accepted-freshness-only' };
}
