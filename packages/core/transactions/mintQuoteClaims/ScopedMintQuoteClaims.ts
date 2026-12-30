import { Amount } from '@cashu/cashu-ts';
import type { MintOperationRepository, MintQuoteRepository } from '@core/repositories';
import type { MintQuoteRef } from '../../models/QuoteIdentity.ts';
import type { BatchMintOperationRepository } from '../../operations/batchMint/BatchMintOperationRepository.ts';
import {
  canReplaceMint,
  type ExecutingMintOperation,
  type PendingMintOperation,
} from '../../operations/mint/MintOperation.ts';
import { normalizeMintUrl } from '../../utils.ts';

type ActiveMint = PendingMintOperation | ExecutingMintOperation;

export type MintQuoteReservation =
  | { kind: 'free' }
  | { kind: 'reserved'; id: string; standalone?: ActiveMint }
  // A missing canonical row can prevent reservation during upgrade.
  | { kind: 'unassigned'; id: string; standalone?: ActiveMint };

export interface MintQuoteClaimFacts {
  finalizedAmount: Amount;
  reservation: MintQuoteReservation;
  hasStandaloneHistory: boolean;
  /** A non-replaceable standalone or a finalized batch precludes a new fixed-quote plan. */
  fixedClaimId?: string;
}

export interface ScopedMintQuoteClaims {
  getFacts(quote: MintQuoteRef): Promise<MintQuoteClaimFacts>;
  reserve(quote: MintQuoteRef, operationId: string): Promise<boolean>;
  isReservedBy(quote: MintQuoteRef, operationId: string): Promise<boolean>;
  assertReserved(quote: MintQuoteRef, operationId: string): Promise<void>;
  release(quote: MintQuoteRef, operationId: string): Promise<void>;
}

export class RepositoryScopedMintQuoteClaims implements ScopedMintQuoteClaims {
  constructor(
    private readonly mintOperations: Pick<MintOperationRepository, 'getByQuoteId'>,
    private readonly batchMintOperations: Pick<BatchMintOperationRepository, 'listByQuote'>,
    private readonly quotes: Pick<
      MintQuoteRepository,
      'getMintQuoteReservation' | 'reserveMintQuote' | 'releaseMintQuote'
    >,
  ) {}

  async getFacts(quote: MintQuoteRef): Promise<MintQuoteClaimFacts> {
    const mintUrl = normalizeMintUrl(quote.mintUrl);
    const id = await this.quotes.getMintQuoteReservation(quote);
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

    const standalone = singles.find(
      (op): op is ActiveMint => op.state === 'pending' || op.state === 'executing',
    );
    const outstanding = standalone ?? batches.find((op) => op.state === 'executing');
    const reservation: MintQuoteReservation =
      id !== null
        ? { kind: 'reserved', id, standalone: standalone?.id === id ? standalone : undefined }
        : outstanding
          ? { kind: 'unassigned', id: outstanding.id, standalone }
          : { kind: 'free' };
    return {
      finalizedAmount,
      reservation,
      hasStandaloneHistory: singles.length > 0,
      fixedClaimId:
        quote.method === 'bolt11'
          ? (singles.find((op) => !canReplaceMint(op))?.id ??
            batches.find((op) => op.state === 'finalized')?.id)
          : undefined,
    };
  }

  reserve(quote: MintQuoteRef, operationId: string): Promise<boolean> {
    return this.quotes.reserveMintQuote(quote, operationId);
  }

  async isReservedBy(quote: MintQuoteRef, operationId: string): Promise<boolean> {
    return (await this.quotes.getMintQuoteReservation(quote)) === operationId;
  }

  async assertReserved(quote: MintQuoteRef, operationId: string): Promise<void> {
    if (!(await this.isReservedBy(quote, operationId)))
      throw new Error(`Mint quote ${quote.quoteId} is not reserved by operation ${operationId}`);
  }

  async release(quote: MintQuoteRef, operationId: string): Promise<void> {
    if (!(await this.quotes.releaseMintQuote(quote, operationId)))
      throw new Error(`Mint quote ${quote.quoteId} is not reserved by operation ${operationId}`);
  }
}
