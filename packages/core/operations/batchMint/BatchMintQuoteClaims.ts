import type { Logger } from '../../logging/Logger.ts';
import type { MintQuote } from '../../models/MintQuote.ts';
import type { MintQuoteRef } from '../../models/QuoteIdentity.ts';
import type { MintService } from '../../services/MintService.ts';
import type { MintOperationService } from '../mint/MintOperationService.ts';
import {
  DeferredBatchMintClaim,
  type BatchMintOperationService,
} from './BatchMintOperationService.ts';

export interface BatchMintCandidate extends MintQuoteRef {
  unit: string;
}

export interface BatchMintQuoteClaimsDependencies {
  mintOperations: Pick<MintOperationService, 'getMintQuoteClaim' | 'claimMintQuote'>;
  batchMintOperations: Pick<BatchMintOperationService, 'execute' | 'isBatchMintUnavailable'>;
  mintService: Pick<MintService, 'getNut29BatchMintLimit'>;
  logger?: Logger;
}

/** Group only free, funded quotes. The processor owns reassessment and coalesces fallback work. */
export class BatchMintQuoteClaims {
  private readonly observations = new WeakSet<MintQuote>();

  constructor(private readonly dependencies: BatchMintQuoteClaimsDependencies) {}

  /** An update from our own check is already being processed, even if renewal later fails. */
  isOwnObservation(quote: MintQuote): boolean {
    return this.observations.has(quote);
  }

  async claimMintQuotes(
    claims: readonly BatchMintCandidate[],
    fallback: (claim: BatchMintCandidate) => void,
  ): Promise<void> {
    const groups = new Map<string, BatchMintCandidate[]>();
    for (const claim of claims) {
      const key = JSON.stringify([claim.mintUrl, claim.method, claim.unit]);
      const group = groups.get(key) ?? [];
      group.push(claim);
      groups.set(key, group);
    }

    const { mintService, batchMintOperations } = this.dependencies;
    const limits = new Map<string, number>();
    for (const group of groups.values()) {
      const { mintUrl, method } = group[0]!;
      const key = JSON.stringify([mintUrl, method]);
      let limit = limits.get(key);
      if (limit === undefined) {
        try {
          limit = await mintService.getNut29BatchMintLimit(mintUrl, method);
        } catch (error) {
          this.dependencies.logger?.debug('Could not determine batch mint limit', {
            mintUrl,
            method,
            error: error instanceof Error ? error.message : String(error),
          });
          limit = 0;
        }
        limits.set(key, limit);
      }
      const size = limit < 2 ? 1 : limit;
      for (let start = 0; start < group.length; start += size) {
        const chunk = group.slice(start, start + size);
        if (chunk.length === 1 || batchMintOperations.isBatchMintUnavailable(mintUrl, method)) {
          for (const claim of chunk) await this.claimSingle(claim);
          continue;
        }
        try {
          const operation = await batchMintOperations.execute(
            {
              mintUrl,
              method,
              members: chunk.map(({ quoteId }) => ({ quoteId })),
            },
            { beforePublish: (quote) => this.observations.add(quote) },
          );
          if (operation.state !== 'failed') continue;
        } catch (error) {
          this.dependencies.logger?.warn('Automatic Batch Mint claim was not admitted', {
            mintUrl,
            method,
            quoteIds: chunk.map(({ quoteId }) => quoteId),
            error: error instanceof Error ? error.message : String(error),
          });
          if (error instanceof DeferredBatchMintClaim) continue;
        }
        for (const claim of chunk) fallback(claim);
      }
    }
  }

  private async claimSingle(claim: BatchMintCandidate): Promise<void> {
    try {
      const current = await this.dependencies.mintOperations.getMintQuoteClaim(claim);
      if (current) await this.dependencies.mintOperations.claimMintQuote(current);
    } catch (error) {
      this.dependencies.logger?.warn('Failed to claim mint quote', {
        mintUrl: claim.mintUrl,
        method: claim.method,
        quoteId: claim.quoteId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
