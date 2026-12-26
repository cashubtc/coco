import type { Wallet } from '@cashu/cashu-ts';
import { assertSameUnit } from '@core/amounts';
import type { KeyRingService } from '@core/services';
import { MintQuoteKeyError, MintQuoteValidationError } from '../../../models/Error';
import {
  mintQuoteFromOnchainResponse,
  type MintQuote,
  type MintQuoteOnchainResponse,
} from '../../../models/MintQuote';
import { mintQuoteObservationFromOnchainResponse } from '../../../models/MintQuoteObservationFactory';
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
} from '../../../operations/mint';
import { executeReusableMint, recoverReusableMint } from './ReusableMintIssuance.ts';
import { getReusableMintQuoteValidationError } from './ReusableMintQuoteValidation.ts';

export class MintOnchainHandler implements MintMethodHandler<'onchain'> {
  constructor(private readonly keyRingService: KeyRingService) {}

  async createQuote(ctx: CreateMintQuoteContext<'onchain'>): Promise<MintQuote<'onchain'>> {
    const quoteKey = await this.keyRingService.generateMintQuoteKeyPair();
    const remoteQuote = await this.createRemoteQuote(ctx.wallet, {
      pubkey: quoteKey.publicKeyHex,
      unit: ctx.createQuoteData.unit,
    });

    this.assertQuoteMatchesRequest(remoteQuote, quoteKey.publicKeyHex, ctx.createQuoteData.unit);

    return mintQuoteFromOnchainResponse(ctx.mintUrl, remoteQuote);
  }

  async fetchRemoteQuote(
    ctx: FetchRemoteMintQuoteContext<'onchain'>,
  ): Promise<MintQuote<'onchain'>> {
    const remoteQuote = await ctx.mintAdapter.checkMintQuote(
      ctx.quote.mintUrl,
      'onchain',
      ctx.quote.quoteId,
    );

    this.assertQuoteMatchesRequest(remoteQuote, ctx.quote.quoteData.pubkey, ctx.quote.unit);

    return mintQuoteObservationFromOnchainResponse(ctx.quote.mintUrl, remoteQuote);
  }

  async validateQuoteForPrepare(quote: MintQuote<'onchain'>): Promise<void> {
    await this.requireQuoteKey(quote.quoteData.pubkey);
  }

  execute(ctx: ExecuteContext<'onchain'>): Promise<MintExecutionResult> {
    return executeReusableMint(ctx, this.keyRingService);
  }

  recoverExecuting(ctx: RecoverExecutingContext<'onchain'>): Promise<RecoverExecutingResult> {
    return recoverReusableMint(ctx, this.keyRingService);
  }

  async checkPending(
    ctx: PendingContext<'onchain'>,
  ): Promise<PendingMintObservationResult<'onchain'>> {
    const { operation } = ctx;
    const observedAt = Date.now();
    const remoteQuote = await ctx.mintAdapter.checkMintQuote(
      operation.mintUrl,
      'onchain',
      operation.quoteId,
    );
    const expectedPubkey = operation.pubkey;

    const validationError = getReusableMintQuoteValidationError(remoteQuote, operation);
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

    if (!expectedPubkey) {
      return {
        observedAt,
        quoteSnapshot: remoteQuote,
        validationFailure: {
          reason: `Onchain mint operation ${operation.id} is missing NUT-20 quote pubkey`,
          code: 'missing_quote_pubkey',
          retryable: false,
          observedAt,
        },
      };
    }

    return {
      observedAt,
      quoteSnapshot: remoteQuote,
    };
  }

  private async createRemoteQuote(
    wallet: Wallet,
    payload: { pubkey: string; unit: string },
  ): Promise<MintQuoteOnchainResponse> {
    const quote = await wallet.createMintQuoteOnchain(payload.pubkey);
    assertSameUnit(quote.unit, payload.unit, `Onchain mint quote ${quote.quote}`);
    return quote;
  }

  private async requireQuoteKey(pubkey: string): Promise<void> {
    const quoteKey = await this.keyRingService.getMintQuoteKeyPair(pubkey);
    if (!quoteKey) {
      throw new MintQuoteKeyError(`Missing NUT-20 mint quote key for pubkey ${pubkey}`);
    }
  }

  private assertQuoteMatchesRequest(
    quote: MintQuoteOnchainResponse,
    expectedPubkey: string,
    expectedUnit: string,
  ): void {
    if (quote.pubkey !== expectedPubkey) {
      throw new MintQuoteValidationError(
        `Onchain mint quote ${quote.quote} returned pubkey ${quote.pubkey} instead of requested pubkey ${expectedPubkey}`,
      );
    }

    assertSameUnit(quote.unit, expectedUnit, `Onchain mint quote ${quote.quote}`);
  }
}
