import { Amount } from '@cashu/cashu-ts';
import type { MintOperationRepository } from '@core/repositories';
import type { MintQuoteRef } from '../../models/QuoteIdentity.ts';
import type { ExecutingBatchMintOperation } from '../../operations/batchMint/BatchMintOperation.ts';
import type { BatchMintOperationRepository } from '../../operations/batchMint/BatchMintOperationRepository.ts';
import {
  canReplaceMint,
  type ExecutingMintOperation,
  type PendingMintOperation,
} from '../../operations/mint/MintOperation.ts';
import { normalizeMintUrl } from '../../utils.ts';

export interface MintQuoteClaimFacts {
  finalizedAmount: Amount;
  /** The active operation itself reserves the whole quote, even for a partial draw. */
  active?: PendingMintOperation | ExecutingMintOperation | ExecutingBatchMintOperation;
  hasStandaloneHistory: boolean;
  /** A non-replaceable standalone or a finalized batch precludes a new fixed-quote plan. */
  fixedClaimId?: string;
}

export interface ScopedMintQuoteClaims {
  /** Admission must read these facts and create the operation in the same Wallet transaction. */
  getFacts(quote: MintQuoteRef): Promise<MintQuoteClaimFacts>;
}

export class RepositoryScopedMintQuoteClaims implements ScopedMintQuoteClaims {
  constructor(
    private readonly mintOperations: Pick<MintOperationRepository, 'getByQuoteId'>,
    private readonly batchMintOperations: Pick<BatchMintOperationRepository, 'listByQuote'>,
  ) {}

  async getFacts(quote: MintQuoteRef): Promise<MintQuoteClaimFacts> {
    const mintUrl = normalizeMintUrl(quote.mintUrl);
    const singles = await this.mintOperations.getByQuoteId(mintUrl, quote.method, quote.quoteId);
    const batches = (
      await this.batchMintOperations.listByQuote({ mintUrl, quoteId: quote.quoteId })
    ).filter((operation) => operation.method === quote.method);

    let finalizedAmount = Amount.zero();
    for (const operation of singles) {
      if (operation.state === 'finalized') finalizedAmount = finalizedAmount.add(operation.amount);
    }
    for (const batch of batches) {
      if (batch.state !== 'finalized') continue;
      const member = batch.members.find((member) => member.quoteId === quote.quoteId);
      if (member) finalizedAmount = finalizedAmount.add(member.amount);
    }

    return {
      finalizedAmount,
      active:
        singles.find((op) => op.state === 'pending' || op.state === 'executing') ??
        batches.find((op) => op.state === 'executing'),
      hasStandaloneHistory: singles.length > 0,
      fixedClaimId:
        quote.method === 'bolt11'
          ? (singles.find((op) => !canReplaceMint(op))?.id ??
            batches.find((op) => op.state === 'finalized')?.id)
          : undefined,
    };
  }
}
