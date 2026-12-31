import type { OutputData } from '@cashu/cashu-ts';
import { bytesToHex } from '@noble/curves/utils.js';
import {
  MintOperationError,
  MintQuoteKeyError,
  MintQuoteValidationError,
} from '@core/models/Error.ts';
import { mintQuoteToMethodSnapshot } from '@core/models/MintQuote.ts';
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
import { isV3DrawSignatureRejection } from '@core/operations/mint/MintOperation.ts';
import { hasV3MintOutputs } from '@core/proofs/KeysetSelection.ts';
import type { KeyRingService } from '@core/services/KeyRingService.ts';
import { deserializeOutputData } from '@core/utils.ts';
import { getReusableMintQuoteValidationError } from './ReusableMintQuoteValidation.ts';

type ReusableMethod = 'bolt12' | 'onchain';
type QuoteKeys = Pick<KeyRingService, 'getMintQuoteKeyPair'>;

async function checkQuote({ operation, mintAdapter }: ExecuteContext<ReusableMethod>) {
  const { mintUrl, method, quoteId } = operation;
  // The SDK types snapshot.method as a string. Keep the requested method tied to its response.
  return method === 'bolt12'
    ? { method, snapshot: await mintAdapter.checkMintQuote(mintUrl, 'bolt12', quoteId) }
    : { method, snapshot: await mintAdapter.checkMintQuote(mintUrl, 'onchain', quoteId) };
}

type CheckedQuote = Awaited<ReturnType<typeof checkQuote>>;

function quoteObservation(mintUrl: string, checked: CheckedQuote) {
  return checked.method === 'bolt12'
    ? mintQuoteObservationFromBolt12Response(mintUrl, checked.snapshot)
    : mintQuoteObservationFromOnchainResponse(mintUrl, checked.snapshot);
}

function submitDraw(
  { operation, wallet }: ExecuteContext<ReusableMethod>,
  checked: CheckedQuote,
  secretKey: Uint8Array,
  keep: OutputData[],
) {
  // cashu-ts signs amount_issued from the supplied snapshot. Never retarget an
  // authorized draw, even when a later deposit would cover the same outputs.
  if (
    hasV3MintOutputs(operation.outputData) &&
    !operation.startingAmountIssued?.equals(checked.snapshot.amount_issued)
  )
    throw new MintQuoteValidationError(
      'Mint quote does not match the authorized issuance position',
    );
  const key = bytesToHex(secretKey);
  const options = { keysetId: keep[0]!.blindedMessage.id };
  const outputs = { type: 'custom' as const, data: keep };
  return checked.method === 'bolt12'
    ? wallet.mintProofsBolt12(operation.amount, checked.snapshot, key, options, outputs)
    : wallet.mintProofsOnchain(operation.amount, checked.snapshot, key, options, outputs);
}

function isAlreadyIssuedError(error: unknown): boolean {
  if (error instanceof MintOperationError && (error.code === 20002 || error.code === 11003)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /already (issued|signed)|outputs? already/i.test(message);
}

export async function executeReusableMint(
  ctx: ExecuteContext<ReusableMethod>,
  keys: QuoteKeys,
): Promise<MintExecutionResult> {
  const { operation } = ctx;
  const key = await keys.getMintQuoteKeyPair(operation.pubkey ?? '');
  if (!key) {
    throw new MintQuoteKeyError(
      `Missing NUT-20 mint quote key for pubkey ${operation.pubkey ?? '(missing)'}`,
    );
  }

  const { keep } = deserializeOutputData(operation.outputData);
  const observed = ctx.observedQuote;
  const checked: CheckedQuote =
    observed?.method === 'bolt12'
      ? { method: 'bolt12', snapshot: mintQuoteToMethodSnapshot<'bolt12'>(observed) }
      : observed?.method === 'onchain'
        ? { method: 'onchain', snapshot: mintQuoteToMethodSnapshot<'onchain'>(observed) }
        : await checkQuote(ctx);
  const validationError = getReusableMintQuoteValidationError(checked.snapshot, operation);
  if (validationError) throw validationError;
  const assessment = assessMintQuoteClaimability(quoteObservation(operation.mintUrl, checked), {
    requestedAmount: operation.amount,
  });
  if (assessment.status !== 'claimable') {
    const method = operation.method === 'bolt12' ? 'BOLT12' : 'Onchain';
    throw new MintQuoteValidationError(
      `${method} mint quote ${operation.quoteId} is not claimable: ${assessment.status}`,
    );
  }

  try {
    return { status: 'ISSUED', proofs: await submitDraw(ctx, checked, key.secretKey, keep) };
  } catch (error) {
    // A v3 signature rejection takes precedence over legacy duplicate-message matching.
    if (isV3DrawSignatureRejection(operation, error)) throw error;
    // On-chain initial errors go directly to the coordinator's recovery path.
    if (operation.method === 'bolt12' && isAlreadyIssuedError(error)) {
      return { status: 'ALREADY_ISSUED' };
    }
    throw error;
  }
}

async function restore(
  ctx: RecoverExecutingContext<ReusableMethod>,
): Promise<RecoverExecutingResult | null> {
  try {
    const proofs = await ctx.restoreOutputs();
    return proofs.length > 0 ? { status: 'ISSUED', proofs } : null;
  } catch (error) {
    const { operation } = ctx;
    const method = operation.method === 'bolt12' ? 'BOLT12' : 'onchain';
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger?.warn(`Failed to recover ${method} mint outputs from output data`, {
      mintUrl: operation.mintUrl,
      quoteId: operation.quoteId,
      operationId: operation.id,
      error: message,
    });
    return { status: 'UNRESOLVED', error: message };
  }
}

/** Restore signed outputs first. Only an empty Restore permits checking the balance for replay. */
export async function recoverReusableMint(
  ctx: RecoverExecutingContext<ReusableMethod>,
  keys: QuoteKeys,
): Promise<RecoverExecutingResult> {
  const restored = await restore(ctx);
  if (restored) return restored;

  const { operation } = ctx;
  const { pubkey, quoteId } = operation;
  const method = operation.method === 'bolt12' ? 'BOLT12' : 'onchain';
  if (!pubkey) {
    return {
      status: 'UNRESOLVED',
      error: `Recovered: ${method} mint operation ${operation.id} is missing NUT-20 quote pubkey`,
    };
  }

  let checked: CheckedQuote;
  try {
    checked = await checkQuote(ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger?.warn(`Failed to check ${method} mint quote during recovery`, {
      mintUrl: operation.mintUrl,
      quoteId,
      operationId: operation.id,
      error: message,
    });
    return { status: 'UNRESOLVED', error: message };
  }
  const validationError = getReusableMintQuoteValidationError(checked.snapshot, operation);
  if (validationError) return { status: 'UNRESOLVED', error: validationError.message };

  const key = await keys.getMintQuoteKeyPair(pubkey);
  if (!key) {
    return { status: 'UNRESOLVED', error: `Missing NUT-20 mint quote key for pubkey ${pubkey}` };
  }

  const canonical = await ctx.recordQuoteSnapshot(checked.snapshot);
  // A stale poll may match the original position after the canonical quote has advanced.
  if (
    hasV3MintOutputs(operation.outputData) &&
    (!canonical || !operation.startingAmountIssued?.equals(canonical.amountIssued))
  )
    return { status: 'UNRESOLVED', error: 'Cannot confirm the original issuance position' };
  const assessment = assessMintQuoteClaimability(quoteObservation(operation.mintUrl, checked), {
    ...ctx.localClaimabilityFacts,
    requestedAmount: operation.amount,
  });
  if (assessment.status === 'invalid') {
    return {
      status: 'UNRESOLVED',
      error: `Recovered: ${method} quote ${quoteId} has invalid claimability accounting`,
    };
  }
  if (assessment.status !== 'claimable') {
    return {
      status: 'UNRESOLVED',
      error: `Recovered: ${method} quote ${quoteId} has ${assessment.remoteAvailable} remotely available, requested ${operation.amount}`,
    };
  }

  const { keep } = deserializeOutputData(operation.outputData);
  try {
    return { status: 'ISSUED', proofs: await submitDraw(ctx, checked, key.secretKey, keep) };
  } catch (error) {
    // A replay rejection can follow a successful submission whose response was lost.
    if (isAlreadyIssuedError(error) || isV3DrawSignatureRejection(operation, error)) {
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
