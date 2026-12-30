import { Amount } from '@cashu/cashu-ts';
import { assertSameUnit, normalizeUnit } from '@core/amounts.ts';
import { MintAdmissionError, MintQuoteKeyError, ProofValidationError } from '@core/models/Error.ts';
import { getMintQuoteAmount, type MintQuote } from '@core/models/MintQuote.ts';
import { assessMintQuoteClaimability } from '@core/models/MintQuoteClaimability.ts';
import {
  getOutputProofSecrets,
  isTerminalOperation,
  type ExecutingMintOperation,
  type FailedMintOperation,
  type FinalizedMintOperation,
  type MintOperation,
  type PendingMintOperation,
  type PendingOrLaterOperation,
} from '@core/operations/mint/MintOperation.ts';
import { assertOutputProofs } from '@core/proofs/OutputProofs.ts';
import { hasSameMintQuoteOwnership } from '@core/quotes/MintQuoteOwnership.ts';
import {
  assertUniformMintOutputKeysets,
  getOutputKeysetIds,
  mintOutputPolicy,
} from '@core/proofs/KeysetSelection.ts';
import { mapProofToCoreProof, normalizeMintUrl } from '@core/utils.ts';
import type { CoreProof } from '@core/types.ts';
import type { CoreTransaction } from '../../transactions/CoreTransaction.ts';
import { defineTransition } from '../../transactions/Transition.ts';
import { hasCurrentMintQuoteCheck } from './MintQuoteAdmission.ts';
import type {
  ApplyMintResultInput,
  ApplyMintResult,
  PrepareMintResult,
  BeginMintExecutionResult,
  FailMintResult,
  DeferMintRecoveryInput,
  BeginMintExecutionInput,
  FailMintInput,
  PrepareMintInput,
} from './MintTransitionTypes.ts';

/** Persist the complete output plan and its counter allocation in the caller's transaction. */
export const prepareMint = defineTransition<PrepareMintInput, PrepareMintResult>(
  async (tx, input) => {
    const mintUrl = normalizeMintUrl(input.mintUrl);
    const unit = normalizeUnit(input.unit);
    await tx.mintMetadata.assertCanMint(mintUrl, input.method, unit, input.amount);
    if (input.amount.isZero()) throw new ProofValidationError('Amount must be a positive number');
    const quote = await tx.mintQuotes.getMintQuote(mintUrl, input.method, input.quoteId);
    if (!quote) throw new Error(`Mint quote ${input.quoteId} was not found`);
    assertSameUnit(quote.unit, unit, `Mint quote ${quote.quoteId}`);
    const fixedAmount = getMintQuoteAmount(quote);
    if (fixedAmount && !fixedAmount.equals(input.amount)) {
      throw new Error(
        `Mint quote ${quote.quoteId} amount ${fixedAmount} does not match requested amount ${input.amount}`,
      );
    }
    const existing = await tx.mintOperations.getById(input.operationId);
    if (existing) {
      if (
        existing.mintUrl !== mintUrl ||
        existing.method !== input.method ||
        existing.quoteId !== input.quoteId ||
        existing.unit !== unit ||
        !existing.amount.equals(input.amount)
      ) {
        throw new Error(`Mint operation ${input.operationId} has a different intent`);
      }
      if (existing.state === 'pending') {
        await tx.mintQuoteClaims.assertReserved(quote, existing.id);
        return { operation: existing, changed: false };
      }
      if (existing.state !== 'init')
        throw new Error(`Cannot prepare operation ${existing.id} in state ${existing.state}`);
    }
    const facts = await tx.mintQuoteClaims.getFacts(quote);
    if (
      facts.reservation.kind !== 'free' ||
      !(await tx.mintQuoteClaims.reserve(quote, input.operationId))
    )
      throw new MintAdmissionError(
        'quote_busy',
        quote.quoteId,
        `Mint quote ${quote.quoteId} already has an active operation`,
      );
    if (fixedAmount) {
      if (quote.amountIssued.greaterThanOrEqual(fixedAmount))
        throw new Error('Cannot prepare mint operation: quote is terminal');
      if (facts.fixedClaimId && facts.fixedClaimId !== input.operationId)
        throw new Error(
          `Mint quote ${quote.quoteId} is already tracked by operation ${facts.fixedClaimId}`,
        );
    } else if (
      assessMintQuoteClaimability(quote, {
        finalizedAmount: facts.finalizedAmount,
        requestedAmount: input.amount,
      }).status !== 'claimable' ||
      !hasCurrentMintQuoteCheck(quote, facts, input.check)
    ) {
      throw new MintAdmissionError(
        'insufficient_balance',
        quote.quoteId,
        `Mint quote ${quote.quoteId} has insufficient confirmed balance for ${input.amount}`,
      );
    }
    const pubkey = quote.pubkey;
    if (
      (quote.method !== 'bolt11' && !pubkey) ||
      (pubkey && !(await tx.keypairs.getMintQuoteKey(pubkey)))
    ) {
      throw new MintQuoteKeyError('Missing NUT-20 mint quote key');
    }
    const allocation = await tx.outputs.allocate({
      mintUrl,
      unit,
      activeKeys: input.activeKeys,
      policy: mintOutputPolicy([quote]),
      seed: input.seed,
      keepAmount: input.amount,
      sendAmount: Amount.zero(),
    });
    if (allocation.outputData.keep.length === 0)
      throw new Error('Failed to create deterministic outputs for mint operation');
    const operation: PendingMintOperation = {
      id: input.operationId,
      mintUrl,
      method: input.method,
      methodData: existing?.methodData ?? {},
      quoteId: quote.quoteId,
      amount: input.amount,
      unit,
      request: quote.request,
      expiry: quote.expiry,
      pubkey,
      outputData: allocation.outputData,
      state: 'pending',
      createdAt: existing?.createdAt ?? input.now,
      updatedAt: input.now,
    };
    assertMintOutputPlan(operation);
    if (existing) await tx.mintOperations.update(operation);
    else await tx.mintOperations.create(operation);
    return { operation, counter: allocation.counter, changed: true };
  },
);

/**
 * Ordinary issuance requires current trust before using the reserved quote. If committed mint
 * metadata explicitly marks the saved output keyset inactive while the quote is still claimable,
 * fail the pending operation so a fresh operation can claim the quote on an active keyset. When
 * the quote already reports full issuance, advance to restore-only executing with outputs intact.
 */
export const beginMintExecution = defineTransition<
  BeginMintExecutionInput,
  BeginMintExecutionResult
>(async (tx, input) => {
  const operation = await requireOperation(tx, input.operationId);
  if (operation.state !== 'pending') return { operation, changed: false };
  await tx.mintMetadata.assertTrusted(operation.mintUrl);
  const reservation = await tx.perform(authorizeMintExecution, input);
  if (!reservation.inactiveKeysetIds) return reservation;
  return tx.perform(failMint, {
    operationId: operation.id,
    expectedState: 'pending',
    failure: {
      reason: `Output keyset ${reservation.inactiveKeysetIds.join(', ')} is inactive`,
      code: 'output_keyset_inactive',
      retryable: true,
      observedAt: input.now,
    },
    now: input.now,
  });
});

/**
 * Verify the reservation and authorize the exact persisted output plan in the caller's scope.
 * The caller must authorize issuance in that scope: ordinary execution requires trust;
 * a funded Mint Swap validates its paid source and exact destination child instead.
 */
export const authorizeMintExecution = defineTransition<
  BeginMintExecutionInput,
  BeginMintExecutionResult
>(async (tx, input) => {
  const operation = await requireOperation(tx, input.operationId);
  if (operation.state !== 'pending') return { operation, changed: false };
  const quote = await tx.mintQuotes.getMintQuote(
    operation.mintUrl,
    operation.method,
    operation.quoteId,
  );
  if (!quote) throw new Error(`Mint quote ${operation.quoteId} was not found`);
  const status = await getMintQuoteReservationStatus(tx, operation, quote);
  if (status === 'waiting') return { operation, changed: false };
  assertMintOutputPlan(operation);
  // Complete accounting is positive evidence of issuance, even with a still-active local keyset.
  // Only a new submission needs eligible keys. A funded swap cannot replace a retired plan.
  if (status === 'claimable') {
    if (!hasSameMintQuoteOwnership(quote.method, quote.pubkey, operation.pubkey))
      throw new ProofValidationError('Mint quote lock differs from the prepared request');
    if (operation.pubkey && !(await tx.keypairs.getMintQuoteKey(operation.pubkey)))
      throw new MintQuoteKeyError('Missing NUT-20 mint quote key');
    const inactiveKeysetIds = await tx.mintMetadata.findInactiveKeysets(
      operation.mintUrl,
      operation.unit,
      getOutputKeysetIds(operation.outputData),
      mintOutputPolicy([quote]),
    );
    if (inactiveKeysetIds.length) return { operation, changed: false, inactiveKeysetIds };
  }
  const executing: ExecutingMintOperation = {
    ...operation,
    state: 'executing',
    updatedAt: input.now,
    error: undefined,
  };
  await tx.mintOperations.update(executing);
  return { operation: executing, changed: true, restoreOnly: status === 'complete' };
});

async function getMintQuoteReservationStatus(
  tx: CoreTransaction,
  operation: PendingMintOperation,
  quote: MintQuote,
): Promise<'waiting' | 'claimable' | 'complete'> {
  await tx.mintQuoteClaims.assertReserved(operation, operation.id);
  if (quote.request !== operation.request || normalizeUnit(quote.unit) !== operation.unit)
    throw new ProofValidationError('Mint quote differs from the prepared request');
  const { finalizedAmount } = await tx.mintQuoteClaims.getFacts(operation);
  const assessment = assessMintQuoteClaimability(quote, {
    finalizedAmount,
    requestedAmount: operation.amount,
  });
  if (assessment.status === 'invalid')
    throw new Error(`Mint quote ${operation.quoteId} has invalid claimability accounting`);
  return assessment.status;
}

/**
 * Older Wallets could put a submitted request back into pending. Adopt only the saved plan.
 * Positive proof evidence takes priority over replay order and available balance.
 */
export const adoptLegacyMint = defineTransition<
  { operation: PendingMintOperation | ExecutingMintOperation; signed: boolean; now: number },
  ExecutingMintOperation | null
>(async (tx, { operation, signed, now }) => {
  const current = await requireOperation(tx, operation.id);
  if (
    (current.state !== 'pending' && current.state !== 'executing') ||
    current.state !== operation.state ||
    !sameRequest(current, operation)
  )
    return null;
  const facts = await tx.mintQuoteClaims.getFacts(current);
  const { reservation } = facts;
  if (reservation.kind !== 'legacy' || !reservation.standalone.some((op) => op.id === current.id))
    return null;
  const quote = await tx.mintQuotes.getMintQuote(current.mintUrl, current.method, current.quoteId);
  if (!quote) return null;
  assertMintOutputPlan(current);
  if (!signed) {
    await tx.mintMetadata.assertTrusted(current.mintUrl);
    const first = reservation.firstExecutingId ?? reservation.standalone[0]?.id;
    if (
      first !== current.id ||
      quote.request !== current.request ||
      quote.unit !== current.unit ||
      !hasSameMintQuoteOwnership(current.method, quote.pubkey, current.pubkey)
    )
      return null;
    // A wallet Restore may have committed between the remote check and this transaction.
    if (
      (await tx.proofs.getProofsBySecrets(current.mintUrl, getOutputProofSecrets(current))).length
    )
      return null;
    if (current.state === 'pending') {
      if (
        assessMintQuoteClaimability(quote, {
          finalizedAmount: facts.finalizedAmount,
          requestedAmount: current.amount,
        }).status !== 'claimable'
      )
        return null;
      if (current.method !== 'bolt11' && !current.pubkey) return null;
      if (current.pubkey && !(await tx.keypairs.getMintQuoteKey(current.pubkey))) return null;
      const inactive = await tx.mintMetadata.findInactiveKeysets(
        current.mintUrl,
        current.unit,
        getOutputKeysetIds(current.outputData),
        mintOutputPolicy([quote]),
      );
      if (inactive.length) return null;
    }
  }
  if (!(await tx.mintQuoteClaims.reserve(current, current.id))) return null;
  if (current.state === 'executing') return current;
  const executing: ExecutingMintOperation = { ...current, state: 'executing', updatedAt: now };
  await tx.mintOperations.update(executing);
  return executing;
});

/** Exact output proofs and finalized issuance commit together. Remote accounting is not fabricated. */
export const applyMintResult = defineTransition<ApplyMintResultInput, ApplyMintResult>(
  async (tx, input) => {
    const current = await requireOperation(tx, input.operation.id);
    if (current.state === 'init' || !sameRequest(current, input.operation))
      throw new Error('Mint result does not match persisted request');
    if (current.state === 'finalized') return { operation: current, proofs: [], changed: false };
    if (current.state !== 'executing')
      throw new Error(`Cannot finalize operation ${current.id} in state ${current.state}`);
    assertMintOutputPlan(current);
    const candidates = mapProofToCoreProof(current.mintUrl, 'ready', input.proofs, {
      unit: current.unit,
      createdByOperationId: current.id,
    });
    const saved = await tx.proofs.getProofsBySecrets(
      current.mintUrl,
      getOutputProofSecrets(current),
    );
    if (new Set(candidates.map((proof) => proof.secret)).size !== candidates.length)
      throw new ProofValidationError('Mint result contains duplicate proofs');
    const bySecret = new Map<string, CoreProof>(
      saved.map((proof) => [
        proof.secret,
        { ...proof, state: 'ready' as const, createdByOperationId: current.id },
      ]),
    );
    for (const proof of candidates) bySecret.set(proof.secret, proof);
    const proofs = [...bySecret.values()];
    assertOutputProofs({
      mintUrl: current.mintUrl,
      unit: current.unit,
      outputData: current.outputData,
      kind: 'keep',
      state: 'ready',
      createdByOperationId: current.id,
      proofs,
    });
    await tx.proofs.saveCreated(current.mintUrl, proofs);
    const operation: FinalizedMintOperation = {
      ...current,
      state: 'finalized',
      updatedAt: input.now,
      error: undefined,
    };
    await tx.mintOperations.update(operation);
    await tx.mintQuoteClaims.release(current, current.id);
    return { operation, proofs: candidates, changed: true };
  },
);

/** Call only with positive non-issuance evidence; transport/validation failures remain recoverable. */
export const failMint = defineTransition<FailMintInput, FailMintResult>(async (tx, input) => {
  const current = await requireOperation(tx, input.operationId);
  if (isTerminalOperation(current)) return { operation: current, changed: false };
  if (current.state !== input.expectedState)
    throw new Error(`Cannot fail operation ${current.id} in state ${current.state}`);
  const operation: FailedMintOperation = {
    ...current,
    state: 'failed',
    updatedAt: input.now,
    error: input.failure.reason,
    terminalFailure: input.failure,
  };
  await tx.mintOperations.update(operation);
  await tx.mintQuoteClaims.release(current, current.id);
  return { operation, changed: true };
});

/** Clean up pre-migration init rows, which never authorized submission. */
export const cleanupMintInit = defineTransition<string, void>(async (tx, operationId) => {
  const current = await tx.mintOperations.getById(operationId);
  if (current?.state !== 'init') return;
  await tx.mintOperations.delete(operationId);
});

/** Preserve the executing reservation and exact request after inconclusive recovery. */
export const deferMintRecovery = defineTransition<DeferMintRecoveryInput, void>(
  async (tx, input) => {
    const current = await requireOperation(tx, input.operation.id);
    if (current.state !== 'executing') return;
    if (!sameRequest(current, input.operation))
      throw new Error('Mint recovery does not match persisted request');
    await tx.mintQuoteClaims.assertReserved(current, current.id);
    await tx.mintOperations.update({ ...current, updatedAt: input.now, error: input.error });
  },
);

async function requireOperation(tx: CoreTransaction, id: string): Promise<MintOperation> {
  const operation = await tx.mintOperations.getById(id);
  if (!operation) throw new Error(`Operation ${id} not found`);
  return operation;
}

function sameRequest(a: PendingOrLaterOperation, b: PendingMintOperation | ExecutingMintOperation) {
  return (
    a.mintUrl === b.mintUrl &&
    a.method === b.method &&
    a.quoteId === b.quoteId &&
    a.unit === b.unit &&
    a.amount.equals(b.amount) &&
    a.pubkey === b.pubkey &&
    a.request === b.request &&
    JSON.stringify(a.outputData) === JSON.stringify(b.outputData)
  );
}

function assertMintOutputPlan(operation: PendingOrLaterOperation): void {
  assertUniformMintOutputKeysets(operation.outputData, mintOutputPolicy([operation]));
  const outputs = operation.outputData.keep;
  const amount = outputs.reduce(
    (sum, output) => sum.add(Amount.from(output.blindedMessage.amount)),
    Amount.zero(),
  );
  if (
    outputs.length === 0 ||
    !amount.equals(operation.amount) ||
    operation.outputData.send.length !== 0 ||
    new Set(outputs.map((output) => output.secret)).size !== outputs.length
  ) {
    throw new ProofValidationError('Mint output plan does not match operation amount');
  }
}
