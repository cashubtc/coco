import type { Amount } from '@cashu/cashu-ts';
import type { MintQuote } from '../../models/MintQuote.ts';
import {
  matchesMintQuoteIdentity,
  sameMintQuoteAccounting,
} from '../../quotes/MintQuoteObservation.ts';
import type { MintQuoteFreshness } from '../../quotes/MintQuoteFreshness.ts';
import type { MintQuoteClaimFacts } from '../../transactions/mintQuoteClaims/ScopedMintQuoteClaims.ts';

/** Accounting and local issuance seen together at preflight. */
export interface MintQuoteCheck {
  quote: MintQuote;
  finalizedAmount: Amount;
}

/** Restore and outside issuance can leave a stale balance even with no local history. */
export async function checkMintQuoteForAdmission(
  freshness: MintQuoteFreshness,
  quote: MintQuote,
  facts: MintQuoteClaimFacts,
): Promise<MintQuoteCheck | undefined> {
  if (!quote.reusable || facts.active) return;
  return { quote: await freshness.ensureFresh(quote), finalizedAmount: facts.finalizedAmount };
}

/** Admission rechecks both sides of the poll in the transaction that allocates the new plan. */
export function hasCurrentMintQuoteCheck(
  quote: MintQuote,
  facts: MintQuoteClaimFacts,
  check?: MintQuoteCheck,
): boolean {
  if (!quote.reusable) return true;
  return (
    !!check &&
    check.finalizedAmount.equals(facts.finalizedAmount) &&
    matchesMintQuoteIdentity(quote, check.quote) &&
    sameMintQuoteAccounting(quote, check.quote)
  );
}
