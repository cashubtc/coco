import type { Logger } from '../../logging/Logger.ts';
import type { MintService } from '../../services/MintService.ts';
import type { AvailableMintClaim, MintOperationService } from '../mint/MintOperationService.ts';
import { DeferredMintQuoteClaim } from '../mint/MintQuoteAdmission.ts';
import type { BatchMintOperationService } from './BatchMintOperationService.ts';

export interface BatchMintQuoteClaimsDependencies {
  mintOperations: Pick<MintOperationService, 'claimMintQuote'>;
  batchMintOperations: Pick<BatchMintOperationService, 'execute' | 'isBatchMintUnavailable'>;
  mintService: Pick<MintService, 'getNut29BatchMintLimit'>;
  logger?: Logger;
}

/** Group only free, funded quotes. The processor owns reassessment and coalesces fallback work. */
export class BatchMintQuoteClaims {
  constructor(private readonly dependencies: BatchMintQuoteClaimsDependencies) {}

  async claimMintQuotes(
    claims: readonly AvailableMintClaim[],
    fallback: (claim: AvailableMintClaim) => void,
  ): Promise<void> {
    const groups = new Map<string, AvailableMintClaim[]>();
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
        const checks = new Map(chunk.map(({ quoteId, check }) => [quoteId, check]));
        let deferred: string | undefined;
        try {
          const operation = await batchMintOperations.execute(
            {
              mintUrl,
              method,
              members: chunk.map(({ quoteId }) => ({ quoteId })),
            },
            checks,
          );
          if (operation.state !== 'failed') continue;
        } catch (error) {
          if (error instanceof DeferredMintQuoteClaim) deferred = error.quoteId;
          this.dependencies.logger?.warn('Automatic Batch Mint claim was not admitted', {
            mintUrl,
            method,
            quoteIds: chunk.map(({ quoteId }) => quoteId),
            error: error instanceof Error ? error.message : String(error),
          });
        }
        for (const claim of chunk) {
          if (claim.quoteId !== deferred) fallback(claim);
        }
      }
    }
  }

  private async claimSingle(claim: AvailableMintClaim): Promise<void> {
    try {
      await this.dependencies.mintOperations.claimMintQuote(claim);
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
