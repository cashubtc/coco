import {
  Amount,
  type MintQuoteBolt12Response,
  type MintQuoteOnchainResponse,
} from '@cashu/cashu-ts';
import { assertSameUnit } from '@core/amounts';
import type { ExecutingMintOperation, PendingMintOperation } from '@core/operations/mint';
import { hasV3MintOutputs } from '@core/proofs/KeysetSelection.ts';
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

/**
 * Only the persisted reservation can supply the signing position. Give cashu-ts the paid
 * balance needed for that draw even when the fresh check lags the authorizing observation.
 * This argument is never recorded as a Quote Observation.
 */
export function reusableMintSubmissionQuote<T extends ReusableMintQuoteResponse>(
  operation: ExecutingMintOperation<'bolt12' | 'onchain'>,
  remoteQuote: T,
): T {
  const start = operation.startingAmountIssued;
  if (start === undefined) {
    // Older legacy requests did not sign a position. A missing v3 position is restore-only.
    if (hasV3MintOutputs(operation.outputData)) {
      throw new MintQuoteValidationError(
        `Mint operation ${operation.id} has no starting issuance position`,
      );
    }
    return remoteQuote;
  }
  return {
    ...remoteQuote,
    amount_issued: start,
    amount_paid: Amount.max(remoteQuote.amount_paid, start.add(operation.amount)),
  };
}
