import { Amount, type AmountLike } from '@cashu/cashu-ts';
import { normalizeUnit } from '../amounts.ts';
import type { MintMethodQuoteSnapshot } from '../operations/mint/MintMethodHandler.ts';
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

/** Unversioned repeats are stale for writes but still confirm the same accounting on a poll. */
export function confirmsMintQuoteAccounting(
  incoming: MintQuote,
  canonical: MintQuote,
  disposition: MintQuoteObservationDisposition,
): boolean {
  if (
    disposition === 'ignored-invalid-background' ||
    disposition === 'ignored-conflicting-accounting'
  )
    return false;
  if (
    disposition === 'ignored-stale' &&
    incoming.remoteUpdatedAt !== null &&
    canonical.remoteUpdatedAt !== null
  )
    return false;
  return (
    incoming.amountPaid.equals(canonical.amountPaid) &&
    incoming.amountIssued.equals(canonical.amountIssued)
  );
}

function equalOptionalAmount(
  left: AmountLike | null | undefined,
  right: AmountLike | null | undefined,
) {
  if (left == null || right == null) return left == null && right == null;
  return Amount.from(left).equals(Amount.from(right));
}

/** Remote observations must describe the immutable payment request and its lock. */
export function matchesMintQuoteIdentity(
  existing: MintQuote,
  snapshot: MintMethodQuoteSnapshot,
): boolean {
  if (
    snapshot.quote !== existing.quoteId ||
    snapshot.request !== existing.request ||
    normalizeUnit(snapshot.unit) !== existing.unit ||
    !hasSameMintQuoteOwnership(existing.method, existing.pubkey, snapshot.pubkey)
  ) {
    return false;
  }
  if (existing.method === 'onchain') return true;
  return equalOptionalAmount(
    existing.method === 'bolt11' ? existing.amount : existing.quoteData.amount,
    (snapshot as MintMethodQuoteSnapshot<'bolt11' | 'bolt12'>).amount,
  );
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

function hasMeaningfulChange(existing: MintQuote | null, incoming: MintQuote): boolean {
  if (!existing) return true;
  if (
    existing.method !== incoming.method ||
    existing.quoteId !== incoming.quoteId ||
    existing.request !== incoming.request ||
    existing.unit !== incoming.unit ||
    (existing.expiry || null) !== (incoming.expiry || null) ||
    !hasSameMintQuoteOwnership(existing.method, existing.pubkey, incoming.pubkey) ||
    existing.reusable !== incoming.reusable ||
    !existing.amountPaid.equals(incoming.amountPaid) ||
    !existing.amountIssued.equals(incoming.amountIssued)
  ) {
    return true;
  }

  if (isStatefulMintQuote(existing) && isStatefulMintQuote(incoming)) {
    return !existing.amount.equals(incoming.amount);
  }

  if (existing.method === 'bolt12' && incoming.method === 'bolt12') {
    if (existing.amount === undefined || incoming.amount === undefined) {
      return existing.amount !== incoming.amount;
    }
    return !existing.amount.equals(incoming.amount);
  }

  return false;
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
    (!incoming.amountPaid.equals(existing.amountPaid) ||
      !incoming.amountIssued.equals(existing.amountIssued))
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
    const hasNewerAccounting = incoming.amountPaid
      .add(incoming.amountIssued)
      .greaterThan(existing.amountPaid.add(existing.amountIssued));
    if (!hasNewerAccounting) {
      return {
        resolvedQuote: existing,
        disposition: 'ignored-stale',
      };
    }
  }

  const resolvedQuote = withCanonicalCompatibilityProjection(
    existing.remoteUpdatedAt !== null && incoming.remoteUpdatedAt === null
      ? { ...incoming, remoteUpdatedAt: existing.remoteUpdatedAt }
      : incoming,
  );
  if (hasMeaningfulChange(existing, resolvedQuote)) {
    return { resolvedQuote, disposition: 'accepted-meaningful-change' };
  }
  if (existing.remoteUpdatedAt === resolvedQuote.remoteUpdatedAt) {
    return { resolvedQuote: existing, disposition: 'ignored-unchanged' };
  }
  return { resolvedQuote, disposition: 'accepted-freshness-only' };
}
