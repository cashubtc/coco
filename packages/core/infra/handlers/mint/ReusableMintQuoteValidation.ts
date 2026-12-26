import {
  Amount,
  type MintQuoteBolt12Response,
  type MintQuoteOnchainResponse,
} from '@cashu/cashu-ts';
import { assertSameUnit } from '@core/amounts';
import type { ExecutingMintOperation, PendingMintOperation } from '@core/operations/mint';
import { hasV3MintOutputs } from '@core/proofs/KeysetSelection.ts';
import { MintQuoteValidationError } from '../../../models/Error';

type ReusableMintQuoteResponse = MintQuoteBolt12Response | MintQuoteOnchainResponse;
type ReusableQuoteOperation = Pick<
  PendingMintOperation<'bolt12' | 'onchain'>,
  'method' | 'quoteId' | 'request' | 'unit' | 'pubkey'
>;

/**
 * Returns a validation error when a reusable quote response is not attributable to an operation.
 */
export function getReusableMintQuoteValidationError(
  quote: ReusableMintQuoteResponse,
  operation: ReusableQuoteOperation,
): Error | null {
  const identityLabel = operation.method === 'bolt12' ? 'BOLT12' : 'onchain';
  const quoteLabel = operation.method === 'bolt12' ? 'BOLT12' : 'Onchain';

  try {
    if (quote.quote !== operation.quoteId || quote.request !== operation.request) {
      throw new MintQuoteValidationError(
        `Polled ${identityLabel} mint quote ${quote.quote} ` +
          'conflicts with pending operation identity',
      );
    }
    assertSameUnit(quote.unit, operation.unit, `${quoteLabel} mint quote ${quote.quote}`);
    if (operation.pubkey !== undefined && quote.pubkey !== operation.pubkey) {
      throw new MintQuoteValidationError(
        `${quoteLabel} mint quote ${quote.quote} returned pubkey ${quote.pubkey} ` +
          `instead of requested pubkey ${operation.pubkey}`,
      );
    }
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
