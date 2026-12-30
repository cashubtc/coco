import type { Amount } from '@cashu/cashu-ts';
import { mintQuoteToMethodSnapshot, type MintQuote } from '../../models/MintQuote.ts';
import { matchesMintQuoteIdentity } from '../../quotes/MintQuoteObservation.ts';
import { assessMintQuoteClaimability } from '../../models/MintQuoteClaimability.ts';
import type { QuoteLifecycle } from '../../quotes/QuoteLifecycle.ts';
import type { MintQuoteClaimFacts } from '../../transactions/mintQuoteClaims/ScopedMintQuoteClaims.ts';

/** Accounting and local issuance seen together at preflight. Only a potential remainder needs a poll. */
export interface MintQuoteCheck {
  quote: MintQuote;
  finalizedAmount: Amount;
}

/**
 * Remote issuance may include draws made elsewhere. After a local settlement, the greater of
 * remote and local issuance is only a lower bound. Confirm any apparent remainder at the mint.
 */
export async function checkMintQuoteRemainder(
  lifecycle: Pick<QuoteLifecycle, 'refreshMintQuoteForClaim'>,
  quote: MintQuote,
  facts: MintQuoteClaimFacts,
): Promise<MintQuoteCheck | undefined> {
  if (
    !quote.reusable ||
    facts.reservation.kind !== 'free' ||
    facts.finalizedAmount.isZero() ||
    assessMintQuoteClaimability(quote, facts).status !== 'claimable'
  )
    return;
  return {
    quote: await lifecycle.refreshMintQuoteForClaim(quote),
    finalizedAmount: facts.finalizedAmount,
  };
}

/** Admission rechecks both sides of the poll in the transaction that allocates the new plan. */
export function hasCurrentMintQuoteCheck(
  quote: MintQuote,
  facts: MintQuoteClaimFacts,
  check?: MintQuoteCheck,
): boolean {
  if (!quote.reusable || facts.finalizedAmount.isZero()) return true;
  return (
    !!check &&
    check.finalizedAmount.equals(facts.finalizedAmount) &&
    check.quote.mintUrl === quote.mintUrl &&
    check.quote.method === quote.method &&
    matchesMintQuoteIdentity(quote, mintQuoteToMethodSnapshot(check.quote)) &&
    check.quote.amountPaid.equals(quote.amountPaid) &&
    check.quote.amountIssued.equals(quote.amountIssued)
  );
}
