import type { MintQuoteBolt12Response, MintQuoteOnchainResponse } from '@cashu/cashu-ts';
import { assertSameUnit } from '@core/amounts';
import type { PendingMintOperation } from '@core/operations/mint';
import { MintQuoteValidationError } from '../../../models/Error';
import type { MintQuote } from '../../../models/MintQuote';

export type ReusableMethod = 'bolt12' | 'onchain';
type ReusableMintQuoteResponse = MintQuoteBolt12Response | MintQuoteOnchainResponse;
type ReusableQuoteOperation = Pick<
  PendingMintOperation<ReusableMethod>,
  'method' | 'quoteId' | 'request' | 'unit' | 'pubkey'
>;

function quoteLabel(method: ReusableMethod, quote: ReusableMintQuoteResponse): string {
  return `${method === 'bolt12' ? 'BOLT12' : 'Onchain'} mint quote ${quote.quote}`;
}

function assertQuotePubkey(
  quote: ReusableMintQuoteResponse,
  expected: string,
  label: string,
): void {
  if (quote.pubkey !== expected) {
    throw new MintQuoteValidationError(
      `${label} returned pubkey ${quote.pubkey} instead of requested pubkey ${expected}`,
    );
  }
}

// Preserve error precedence when both fields differ. Creation checks the unit first,
// while refresh checks ownership against the stored quote first.
export function assertCreatedReusableMintQuote(
  quote: ReusableMintQuoteResponse,
  request: { method: ReusableMethod; unit: string; pubkey: string },
): void {
  const label = quoteLabel(request.method, quote);
  assertSameUnit(quote.unit, request.unit, label);
  assertQuotePubkey(quote, request.pubkey, label);
}

export function assertRefreshedReusableMintQuote(
  quote: ReusableMintQuoteResponse,
  stored: MintQuote<ReusableMethod>,
): void {
  const label = quoteLabel(stored.method, quote);
  assertQuotePubkey(quote, stored.quoteData.pubkey, label);
  assertSameUnit(quote.unit, stored.unit, label);
}

/**
 * Returns a validation error when a reusable quote response is not attributable to an operation.
 */
export function getReusableMintQuoteValidationError(
  quote: ReusableMintQuoteResponse,
  operation: ReusableQuoteOperation,
): Error | null {
  const identityLabel = operation.method === 'bolt12' ? 'BOLT12' : 'onchain';
  try {
    if (quote.quote !== operation.quoteId || quote.request !== operation.request) {
      throw new MintQuoteValidationError(
        `Polled ${identityLabel} mint quote ${quote.quote} ` +
          'conflicts with pending operation identity',
      );
    }
    const label = quoteLabel(operation.method, quote);
    assertSameUnit(quote.unit, operation.unit, label);
    if (operation.pubkey !== undefined) assertQuotePubkey(quote, operation.pubkey, label);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}
