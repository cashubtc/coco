import { Amount, type AmountLike } from '@cashu/cashu-ts';
import { MintQuoteValidationError } from '../models/Error.ts';
import { deriveBolt11MintQuoteState } from '../models/MintQuote.ts';

/** Accept either full accounting or the legacy fixed amount and state. */
export function normalizeBolt11MintQuoteAccounting(quote: Record<string, unknown>) {
  const amount = quote.amount == null ? undefined : Amount.from(quote.amount as AmountLike);
  if (!amount || amount.isZero()) {
    throw new MintQuoteValidationError(`Mint quote ${quote.quote} has invalid amount`);
  }

  let paid: Amount;
  let issued: Amount;
  if (quote.amount_paid === undefined && quote.amount_issued === undefined) {
    if (quote.state !== 'UNPAID' && quote.state !== 'PAID' && quote.state !== 'ISSUED') {
      throw new MintQuoteValidationError(
        `Mint quote ${quote.quote} lacks accounting and compatibility state`,
      );
    }
    paid = quote.state === 'UNPAID' ? Amount.zero() : amount;
    issued = quote.state === 'ISSUED' ? amount : Amount.zero();
  } else {
    if (quote.amount_paid == null || quote.amount_issued == null) {
      throw new MintQuoteValidationError(`Mint quote ${quote.quote} has incomplete accounting`);
    }
    paid = Amount.from(quote.amount_paid as AmountLike);
    issued = Amount.from(quote.amount_issued as AmountLike);
    if (issued.greaterThan(paid)) {
      throw new MintQuoteValidationError(
        `Mint quote ${quote.quote} has amount_issued greater than amount_paid`,
      );
    }
  }

  return {
    amount,
    amount_paid: paid,
    amount_issued: issued,
    state: deriveBolt11MintQuoteState(paid, issued),
  };
}
