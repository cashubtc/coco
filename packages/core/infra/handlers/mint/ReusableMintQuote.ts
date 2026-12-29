import { MintQuoteKeyError } from '@core/models/Error.ts';
import type { MintQuote } from '@core/models/MintQuote.ts';
import type {
  FetchRemoteMintQuoteContext,
  MintMethodQuoteSnapshot,
  PendingContext,
  PendingMintObservationResult,
} from '@core/operations/mint';
import type { KeyRingService } from '@core/services/KeyRingService.ts';
import {
  assertRefreshedReusableMintQuote,
  getReusableMintQuoteValidationError,
  type ReusableMethod,
} from './ReusableMintQuoteValidation.ts';

export async function fetchReusableMintQuote<M extends ReusableMethod>({
  quote,
  mintAdapter,
}: FetchRemoteMintQuoteContext<M>): Promise<MintMethodQuoteSnapshot<M>> {
  const { mintUrl, method, quoteId } = quote;
  const snapshot = await mintAdapter.checkMintQuote(mintUrl, method, quoteId);
  assertRefreshedReusableMintQuote(snapshot, quote);
  return snapshot;
}

export async function validateReusableMintQuoteForPrepare(
  quote: MintQuote<ReusableMethod>,
  keys: Pick<KeyRingService, 'getMintQuoteKeyPair'>,
): Promise<void> {
  const { pubkey } = quote.quoteData;
  if (!(await keys.getMintQuoteKeyPair(pubkey))) {
    throw new MintQuoteKeyError(`Missing NUT-20 mint quote key for pubkey ${pubkey}`);
  }
}

export async function checkPendingReusableMint<M extends ReusableMethod>({
  operation,
  mintAdapter,
}: PendingContext<M>): Promise<PendingMintObservationResult<M>> {
  const observedAt = Date.now();
  const { mintUrl, method, quoteId } = operation;
  const quoteSnapshot = await mintAdapter.checkMintQuote(mintUrl, method, quoteId);
  const validationError = getReusableMintQuoteValidationError(quoteSnapshot, operation);
  if (validationError) {
    return {
      observedAt,
      validationFailure: {
        reason: validationError.message,
        code: 'invalid_quote',
        retryable: false,
        observedAt,
      },
    };
  }

  // The coordinator can record a matching observation even if the operation lacks its pubkey.
  if (!operation.pubkey) {
    const label = method === 'bolt12' ? 'BOLT12' : 'Onchain';
    return {
      observedAt,
      quoteSnapshot,
      validationFailure: {
        reason: `${label} mint operation ${operation.id} is missing NUT-20 quote pubkey`,
        code: 'missing_quote_pubkey',
        retryable: false,
        observedAt,
      },
    };
  }

  return { observedAt, quoteSnapshot };
}
