import type { Amount } from '@cashu/cashu-ts';
import { MintQuoteValidationError } from '../../models/Error.ts';
import { mintQuoteToMethodSnapshot, type MintQuote } from '../../models/MintQuote.ts';
import { matchesMintQuoteIdentity } from '../../quotes/MintQuoteObservation.ts';
import type { QuoteLifecycle } from '../../quotes/QuoteLifecycle.ts';
import type { MintQuoteClaimFacts } from '../../transactions/mintQuoteClaims/ScopedMintQuoteClaims.ts';
import { normalizeMintUrl } from '../../utils.ts';
import type { BatchMintOperation } from '../batchMint/BatchMintOperation.ts';
import { MintScopedLock } from '../MintScopedLock.ts';
import type { MintOperation } from './MintOperation.ts';

/** The verified canonical balance and the local issuance total from preflight. */
export interface MintQuoteCheck {
  quote: MintQuote;
  finalizedAmount: Amount;
  /** Only reusable quotes are tied to the session's last local settlement. */
  generation?: number;
}

/** An automatic batch may retry other members independently, but this quote needs a later trigger. */
export class DeferredMintQuoteClaim extends Error {
  constructor(
    readonly quoteId: string,
    cause: unknown,
  ) {
    super(`Could not verify mint quote ${quoteId}`, { cause });
  }
}

/** Shared rules for obtaining and releasing a Mint Quote reservation in this session. */
export class MintQuoteAdmission {
  constructor(
    private readonly lifecycle: Pick<
      QuoteLifecycle,
      'getMintQuoteForAdmission' | 'mintQuoteFreshness'
    >,
    private readonly lock = new MintScopedLock(),
  ) {}

  /**
   * A reusable quote may have paid out elsewhere or through Restore without local operation history.
   * A zero finalized total is subject to the same verification as any other draw.
   */
  async check(quote: MintQuote, facts: MintQuoteClaimFacts): Promise<MintQuoteCheck | undefined> {
    if (!quote.reusable || facts.active) return;
    return {
      generation: this.lifecycle.mintQuoteFreshness.generation(quote),
      quote: await this.lifecycle.getMintQuoteForAdmission(quote),
      finalizedAmount: facts.finalizedAmount,
    };
  }

  /**
   * Other batch members, mint metadata or an unlock prompt can outlast an earlier check.
   * Check the clock just before opening the transaction, under the same lock as settlement.
   * Release the lock for any new polls. Keep the original local totals for transactional comparison.
   */
  async admit<Inputs, Result>(
    mintUrl: string,
    checks: Map<string, MintQuoteCheck>,
    loadInputs: () => Promise<Inputs>,
    reserve: (inputs: Inputs) => Promise<Result>,
    mode: 'automatic-batch' | 'ordinary' = 'ordinary',
  ): Promise<Result> {
    const freshness = this.lifecycle.mintQuoteFreshness;
    let inputs: Inputs | undefined;
    for (let attempt = 0; ; attempt++) {
      const release = await this.lock.acquire(normalizeMintUrl(mintUrl));
      const expired: MintQuoteCheck[] = [];
      try {
        inputs ??= await loadInputs();
        for (const [quoteId, check] of checks) {
          if (!check.quote.reusable) continue;
          // A settlement during preflight retires the attempt. Admission will reject a missing check.
          if (check.generation !== freshness.generation(check.quote)) checks.delete(quoteId);
          else if (!freshness.isFresh(check.quote)) expired.push(check);
        }
        if (!expired.length) return await reserve(inputs);
      } finally {
        release();
      }
      for (const check of expired) {
        const { quoteId } = check.quote;
        try {
          if (attempt > 0)
            throw new MintQuoteValidationError('Mint quote checks expired during preparation');
          const current = await this.lifecycle.getMintQuoteForAdmission(check.quote);
          checks.set(quoteId, { ...check, quote: current });
        } catch (error) {
          if (mode === 'automatic-batch') throw new DeferredMintQuoteClaim(quoteId, error);
          throw error;
        }
      }
    }
  }

  /** Retire pre-settlement evidence before a released reservation is visible to another admission. */
  async commit<Result extends { changed: boolean; operation: MintOperation | BatchMintOperation }>(
    operation: MintOperation | BatchMintOperation,
    commit: () => Promise<Result>,
  ): Promise<Result> {
    if (operation.method === 'bolt11') return commit();
    return this.lock.run(normalizeMintUrl(operation.mintUrl), async () => {
      const result = await commit();
      const settled = result.operation;
      if (result.changed && (settled.state === 'finalized' || settled.state === 'failed')) {
        const members = 'members' in settled ? settled.members : [settled];
        for (const { quoteId } of members)
          this.lifecycle.mintQuoteFreshness.invalidate({ mintUrl: settled.mintUrl, quoteId });
      }
      return result;
    });
  }

  /** Archived outputs can change the balance without leaving an operation in history. */
  async commitArchive<Result>(
    { mintUrl, quoteIds }: { mintUrl: string; quoteIds: readonly string[] },
    commit: () => Promise<Result>,
  ): Promise<Result> {
    return this.lock.run(normalizeMintUrl(mintUrl), async () => {
      const result = await commit();
      for (const quoteId of quoteIds)
        this.lifecycle.mintQuoteFreshness.invalidate({ mintUrl, quoteId });
      return result;
    });
  }
}

/** Admission rechecks both sides of the poll in the transaction that allocates the new plan. */
export function hasCurrentMintQuoteCheck(
  quote: MintQuote,
  facts: MintQuoteClaimFacts,
  check?: MintQuoteCheck,
): boolean {
  if (!quote.reusable) return true;
  return (
    !!check &&
    check.finalizedAmount.equals(facts.finalizedAmount) &&
    check.quote.mintUrl === quote.mintUrl &&
    check.quote.method === quote.method &&
    matchesMintQuoteIdentity(quote, mintQuoteToMethodSnapshot(check.quote)) &&
    check.quote.amountPaid.equals(quote.amountPaid) &&
    check.quote.amountIssued.equals(quote.amountIssued)
  );
}
