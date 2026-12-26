import { bytesToHex } from '@noble/curves/utils.js';
import {
  MintOperationError,
  MintQuoteKeyError,
  MintQuoteValidationError,
} from '@core/models/Error.ts';
import { assessMintQuoteClaimability } from '@core/models/MintQuoteClaimability.ts';
import {
  mintQuoteObservationFromBolt12Response,
  mintQuoteObservationFromOnchainResponse,
} from '@core/models/MintQuoteObservationFactory.ts';
import type {
  ExecuteContext,
  MintExecutionResult,
  RecoverExecutingContext,
  RecoverExecutingResult,
} from '@core/operations/mint';
import { hasV3MintOutputs } from '@core/proofs/KeysetSelection.ts';
import type { KeyRingService } from '@core/services/KeyRingService.ts';
import { deserializeOutputData } from '@core/utils.ts';
import { isAlreadyIssuedError, shouldRestoreAfterMintRetry } from './MintIssuanceErrors.ts';
import {
  getReusableMintQuoteValidationError,
  reusableMintSubmissionQuote,
} from './ReusableMintQuoteValidation.ts';

type ReusableMethod = 'bolt12' | 'onchain';
type QuoteKeys = Pick<KeyRingService, 'getMintQuoteKeyPair'>;

async function checkQuote({ operation, mintAdapter }: ExecuteContext<ReusableMethod>) {
  const { mintUrl, method, quoteId } = operation;
  let checked;
  if (method === 'bolt12') {
    const snapshot = await mintAdapter.checkMintQuote(mintUrl, method, quoteId);
    const observation = mintQuoteObservationFromBolt12Response(mintUrl, snapshot);
    checked = { method, snapshot, observation } as const;
  } else {
    const snapshot = await mintAdapter.checkMintQuote(mintUrl, method, quoteId);
    const observation = mintQuoteObservationFromOnchainResponse(mintUrl, snapshot);
    checked = { method, snapshot, observation } as const;
  }
  const error = getReusableMintQuoteValidationError(checked.snapshot, operation);
  if (error) throw error;
  return checked;
}

type CheckedQuote = Awaited<ReturnType<typeof checkQuote>>;

async function submitDraw(
  { operation, wallet }: ExecuteContext<ReusableMethod>,
  checked: CheckedQuote,
  secretKey: Uint8Array,
) {
  const { keep } = deserializeOutputData(operation.outputData);
  const options = { keysetId: keep[0]!.blindedMessage.id };
  const outputs = { type: 'custom' as const, data: keep };
  const key = bytesToHex(secretKey);
  return checked.method === 'bolt12'
    ? wallet.mintProofsBolt12(
        operation.amount,
        reusableMintSubmissionQuote(operation, checked.snapshot),
        key,
        options,
        outputs,
      )
    : wallet.mintProofsOnchain(
        operation.amount,
        reusableMintSubmissionQuote(operation, checked.snapshot),
        key,
        options,
        outputs,
      );
}

/** Compatibility with older reusable-quote endpoints that omit the NUT error code. */
function reportsSignedOutputs(error: unknown): boolean {
  if (error instanceof MintOperationError) return false;
  return /already (issued|signed)|outputs? already/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

export async function executeReusableMint(
  ctx: ExecuteContext<ReusableMethod>,
  keys: QuoteKeys,
): Promise<MintExecutionResult> {
  const { operation } = ctx;
  const key = operation.pubkey && (await keys.getMintQuoteKeyPair(operation.pubkey));
  if (!key)
    throw new MintQuoteKeyError(
      `Missing NUT-20 mint quote key for pubkey ${operation.pubkey ?? '(missing)'}`,
    );
  const checked = await checkQuote(ctx);
  const assessment = assessMintQuoteClaimability(checked.observation, {
    requestedAmount: operation.amount,
  });
  if (assessment.status === 'invalid') {
    const method = operation.method === 'bolt12' ? 'BOLT12' : 'Onchain';
    throw new MintQuoteValidationError(
      `${method} mint quote ${operation.quoteId} is not claimable: invalid`,
    );
  }
  // Only v3 signs the issuance position. Legacy siblings can share a starting balance.
  if (
    operation.startingAmountIssued !== undefined &&
    hasV3MintOutputs(operation.outputData) &&
    checked.snapshot.amount_issued.greaterThan(operation.startingAmountIssued)
  ) {
    return { status: 'ALREADY_ISSUED', quoteSnapshot: checked.snapshot };
  }
  try {
    return { status: 'ISSUED', proofs: await submitDraw(ctx, checked, key.secretKey) };
  } catch (error) {
    if (isAlreadyIssuedError(error) || reportsSignedOutputs(error))
      return { status: 'ALREADY_ISSUED' };
    throw error;
  }
}

async function restore(
  ctx: RecoverExecutingContext<ReusableMethod>,
): Promise<RecoverExecutingResult | null> {
  try {
    const proofs = await ctx.restoreOutputs();
    return proofs.length ? { status: 'ISSUED', proofs } : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger?.warn('Failed to recover mint outputs', {
      operationId: ctx.operation.id,
      mintUrl: ctx.operation.mintUrl,
      quoteId: ctx.operation.quoteId,
      error: message,
    });
    return { status: 'UNRESOLVED', error: message };
  }
}

/** Restore first. Legacy draws can replay their exact outputs after a sibling issues. */
export async function recoverReusableMint(
  ctx: RecoverExecutingContext<ReusableMethod>,
  keys: QuoteKeys,
): Promise<RecoverExecutingResult> {
  const restored = await restore(ctx);
  if (restored) return restored;
  const { operation } = ctx;
  const { pubkey, quoteId, startingAmountIssued } = operation;
  const method = operation.method === 'bolt12' ? 'BOLT12' : 'onchain';
  if (!pubkey)
    return {
      status: 'UNRESOLVED',
      error: `Recovered: ${method} mint operation ${operation.id} is missing NUT-20 quote pubkey`,
    };

  let checked: CheckedQuote;
  try {
    checked = await checkQuote(ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger?.warn('Failed to check mint quote during recovery', {
      operationId: operation.id,
      mintUrl: operation.mintUrl,
      quoteId,
      error: message,
    });
    return { status: 'UNRESOLVED', error: message };
  }
  const canonical = await ctx.recordQuoteSnapshot(checked.snapshot);
  const assessment = assessMintQuoteClaimability(checked.observation, {
    ...ctx.localClaimabilityFacts,
    requestedAmount: operation.amount,
  });
  if (assessment.status !== 'claimable') {
    return {
      status: 'UNRESOLVED',
      error: `Recovered: ${method} quote ${quoteId} is not claimable: ${assessment.status}`,
    };
  }
  const v3 = hasV3MintOutputs(operation.outputData);
  // A stale check can match the v3 signing position after the canonical quote has advanced.
  if (
    v3 &&
    startingAmountIssued !== undefined &&
    (!checked.snapshot.amount_issued.equals(startingAmountIssued) ||
      (canonical && !canonical.amountIssued.equals(startingAmountIssued)))
  ) {
    return {
      status: 'UNRESOLVED',
      error: `Recovered: ${method} quote ${quoteId} issuance position changed`,
    };
  }
  const key = await keys.getMintQuoteKeyPair(pubkey);
  if (!key)
    return { status: 'UNRESOLVED', error: `Missing NUT-20 mint quote key for pubkey ${pubkey}` };
  try {
    return { status: 'ISSUED', proofs: await submitDraw(ctx, checked, key.secretKey) };
  } catch (error) {
    // CDK 0.17 also returns 20006 for duplicate legacy outputs. This warrants another
    // Restore on a reusable retry, but cannot establish issuance or release a reservation.
    const legacyConflict = !v3 && error instanceof MintOperationError && error.code === 20006;
    if (legacyConflict || shouldRestoreAfterMintRetry(error) || reportsSignedOutputs(error)) {
      return (
        (await restore(ctx)) ?? {
          status: 'UNRESOLVED',
          error: `Recovered: ${method} quote ${quoteId} may have issued but proofs were not recoverable`,
        }
      );
    }
    if (error instanceof MintOperationError && error.code === 20007) {
      return {
        status: 'REJECTED',
        error: `Recovered: ${method} quote ${quoteId} expired while executing mint`,
      };
    }
    return { status: 'UNRESOLVED', error: error instanceof Error ? error.message : String(error) };
  }
}
