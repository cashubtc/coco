import type { Amount, MintQuoteBolt12Response } from '@cashu/cashu-ts';
import { normalizeUnitAmount } from '@core/amounts';
import { MintQuoteValidationError } from '@core/models/Error.ts';
import { mintQuoteFromBolt12Response, type MintQuote } from '@core/models/MintQuote.ts';
import { mintQuoteObservationFromBolt12Response } from '@core/models/MintQuoteObservationFactory.ts';
import type {
  CreateMintQuoteContext,
  ExecuteContext,
  FetchRemoteMintQuoteContext,
  MintExecutionResult,
  MintMethodHandler,
  PendingContext,
  PendingMintObservationResult,
  RecoverExecutingContext,
  RecoverExecutingResult,
} from '@core/operations/mint';
import type { KeyRingService } from '@core/services/KeyRingService.ts';
import { executeReusableMint, recoverReusableMint } from './ReusableMintIssuance.ts';
import {
  checkPendingReusableMint,
  fetchReusableMintQuote,
  validateReusableMintQuoteForPrepare,
} from './ReusableMintQuote.ts';
import { assertCreatedReusableMintQuote } from './ReusableMintQuoteValidation.ts';

export class MintBolt12Handler implements MintMethodHandler<'bolt12'> {
  constructor(private readonly keyRingService: KeyRingService) {}

  async createQuote(ctx: CreateMintQuoteContext<'bolt12'>): Promise<MintQuote<'bolt12'>> {
    const { publicKeyHex: pubkey } = await this.keyRingService.generateMintQuoteKeyPair();
    const amount = ctx.createQuoteData.amount
      ? normalizeUnitAmount(ctx.createQuoteData.amount).amount
      : undefined;
    const remoteQuote = await ctx.wallet.createMintQuoteBolt12(pubkey, {
      amount,
      description: ctx.createQuoteData.description,
    });
    assertCreatedReusableMintQuote(remoteQuote, {
      method: 'bolt12',
      unit: ctx.createQuoteData.unit,
      pubkey,
    });
    this.assertQuoteAmount(remoteQuote, amount);

    return mintQuoteFromBolt12Response(ctx.mintUrl, remoteQuote);
  }

  async fetchRemoteQuote(ctx: FetchRemoteMintQuoteContext<'bolt12'>): Promise<MintQuote<'bolt12'>> {
    const remoteQuote = await fetchReusableMintQuote(ctx);
    this.assertQuoteAmount(remoteQuote, ctx.quote.quoteData.amount);

    return mintQuoteObservationFromBolt12Response(ctx.quote.mintUrl, remoteQuote);
  }

  validateQuoteForPrepare(quote: MintQuote<'bolt12'>): Promise<void> {
    return validateReusableMintQuoteForPrepare(quote, this.keyRingService);
  }

  execute(ctx: ExecuteContext<'bolt12'>): Promise<MintExecutionResult> {
    return executeReusableMint(ctx, this.keyRingService);
  }

  recoverExecuting(ctx: RecoverExecutingContext<'bolt12'>): Promise<RecoverExecutingResult> {
    return recoverReusableMint(ctx, this.keyRingService);
  }

  checkPending(ctx: PendingContext<'bolt12'>): Promise<PendingMintObservationResult<'bolt12'>> {
    return checkPendingReusableMint(ctx);
  }

  private assertQuoteAmount(quote: MintQuoteBolt12Response, expectedAmount?: Amount): void {
    if (expectedAmount === undefined) {
      return;
    }

    if (!quote.amount || !quote.amount.equals(expectedAmount)) {
      const observedAmount = quote.amount ?? '(missing)';
      throw new MintQuoteValidationError(
        `Mint quote ${quote.quote} amount ${observedAmount} ` +
          `does not match requested amount ${expectedAmount}`,
      );
    }
  }
}
