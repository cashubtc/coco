import { mintQuoteFromOnchainResponse, type MintQuote } from '@core/models/MintQuote.ts';
import { mintQuoteObservationFromOnchainResponse } from '@core/models/MintQuoteObservationFactory.ts';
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

export class MintOnchainHandler implements MintMethodHandler<'onchain'> {
  constructor(private readonly keyRingService: KeyRingService) {}

  async createQuote(ctx: CreateMintQuoteContext<'onchain'>): Promise<MintQuote<'onchain'>> {
    const { publicKeyHex: pubkey } = await this.keyRingService.generateMintQuoteKeyPair();
    const remoteQuote = await ctx.wallet.createMintQuoteOnchain(pubkey);
    assertCreatedReusableMintQuote(remoteQuote, {
      method: 'onchain',
      unit: ctx.createQuoteData.unit,
      pubkey,
    });

    return mintQuoteFromOnchainResponse(ctx.mintUrl, remoteQuote);
  }

  async fetchRemoteQuote(
    ctx: FetchRemoteMintQuoteContext<'onchain'>,
  ): Promise<MintQuote<'onchain'>> {
    const remoteQuote = await fetchReusableMintQuote(ctx);

    return mintQuoteObservationFromOnchainResponse(ctx.quote.mintUrl, remoteQuote);
  }

  validateQuoteForPrepare(quote: MintQuote<'onchain'>): Promise<void> {
    return validateReusableMintQuoteForPrepare(quote, this.keyRingService);
  }

  execute(ctx: ExecuteContext<'onchain'>): Promise<MintExecutionResult> {
    return executeReusableMint(ctx, this.keyRingService);
  }

  recoverExecuting(ctx: RecoverExecutingContext<'onchain'>): Promise<RecoverExecutingResult> {
    return recoverReusableMint(ctx, this.keyRingService);
  }

  checkPending(ctx: PendingContext<'onchain'>): Promise<PendingMintObservationResult<'onchain'>> {
    return checkPendingReusableMint(ctx);
  }
}
