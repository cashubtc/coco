import { Amount } from '@cashu/cashu-ts';
import { assertSameUnit, normalizeUnit } from '@core/amounts.ts';
import { MintQuoteKeyError, ProofValidationError } from '@core/models/Error.ts';
import { getMintQuoteAmount } from '@core/models/MintQuote.ts';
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
import { mapProofToCoreProof, normalizeMintUrl, type SerializedOutputData } from '@core/utils.ts';
import type { CoreProof } from '@core/types.ts';
import type { CoreTransaction } from '../../transactions/CoreTransaction.ts';
import { defineTransition } from '../../transactions/Transition.ts';
import {
  claimabilityFacts,
  holdsAtomicQuote,
} from '../../transactions/mintQuoteClaims/ScopedMintQuoteClaims.ts';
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
  ReserveMintQuoteForExecutionInput,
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
      if (existing.state === 'pending') return { operation: existing, changed: false };
      if (existing.state !== 'init')
        throw new Error(`Cannot prepare operation ${existing.id} in state ${existing.state}`);
    }
    if (fixedAmount && quote.amountIssued.greaterThanOrEqual(fixedAmount))
      throw new Error(`Cannot prepare mint operation: quote is terminal`);
    if (fixedAmount) {
      const facts = await tx.mintQuoteClaims.getFacts({
        mintUrl,
        method: input.method,
        quoteId: quote.quoteId,
      });
      const sibling = facts.standaloneOperations.find((op) => op.id !== input.operationId);
      if (sibling)
        throw new Error(
          `Mint quote ${quote.quoteId} is already tracked by operation ${sibling.id} in state ${sibling.state}`,
        );
      // A failed Batch Mint Operation provably issued nothing, so it leaves the quote claimable.
      const batch = facts.batchMintOperations.find((op) => op.state !== 'failed');
      if (batch)
        throw new Error(
          `Mint quote ${quote.quoteId} is already claimed by Batch Mint Operation ${batch.id} in state ${batch.state}`,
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
 * Ordinary issuance still requires current trust before reserving paid quote value. Execution
 * begins only on the output plan preflight checked against the submitting Wallet Instance; a plan
 * another caller changed meanwhile is left untouched for a later attempt.
 *
 * With `replacement`, the expected plan's keysets must be stored inactive. The new Output
 * Allocation and the reservation commit together, and only for a quote that is claimable now, so a
 * pending operation never holds a partial replacement. The replaced positions stay consumed
 * (ADR-0019).
 */
export const beginMintExecution = defineTransition<
  BeginMintExecutionInput,
  BeginMintExecutionResult
>(async (tx, input) => {
  const operation = await requireOperation(tx, input.operationId);
  if (operation.state !== 'pending') return { operation, changed: false };
  if (!sameOutputData(operation.outputData, input.expectedOutputData))
    return { operation, changed: false };
  await tx.mintMetadata.assertTrusted(operation.mintUrl);
  if (!(await canReserveMintQuote(tx, operation))) return { operation, changed: false };
  assertMintOutputPlan(operation);
  // A valid Mint plan has exactly one keyset. Check its latest committed status even when
  // preflight planned to keep it, since another session may have refreshed metadata since.
  const keysetId = operation.outputData.keep[0]!.blindedMessage.id;
  const active = await tx.mintMetadata.getKeysetActivity(operation.mintUrl, keysetId);
  if (!input.replacement) {
    if (active !== true)
      throw new ProofValidationError(`Keyset ${keysetId} is not confirmed active`);
    return markMintExecuting(tx, operation, input.now);
  }
  if (active !== false)
    throw new ProofValidationError(`Keyset ${keysetId} is not confirmed inactive`);
  if (await tx.mintSwapOperations.getByChild('mint', operation.id))
    throw new ProofValidationError('A Mint Swap destination must retain its prepared output plan');
  const allocation = await tx.outputs.allocate({
    mintUrl: operation.mintUrl,
    unit: operation.unit,
    activeKeys: input.replacement.activeKeys,
    seed: input.replacement.seed,
    keepAmount: operation.amount,
    sendAmount: Amount.zero(),
  });
  const replanned: PendingMintOperation = {
    ...operation,
    outputData: allocation.outputData,
    updatedAt: input.now,
  };
  assertMintOutputPlan(replanned);
  const started = await markMintExecuting(tx, replanned, input.now);
  return { ...started, counter: allocation.counter };
});

/**
 * Reserve claimable value for the exact persisted output plan in the caller's scope.
 * The caller must authorize issuance in that scope: ordinary execution requires trust;
 * a funded Mint Swap validates its paid source and exact destination child instead.
 */
export const reserveMintQuoteForExecution = defineTransition<
  ReserveMintQuoteForExecutionInput,
  BeginMintExecutionResult
>(async (tx, input) => {
  const operation = await requireOperation(tx, input.operationId);
  if (operation.state !== 'pending') return { operation, changed: false };
  if (!(await canReserveMintQuote(tx, operation))) return { operation, changed: false };
  assertMintOutputPlan(operation);
  return markMintExecuting(tx, operation, input.now);
});

async function markMintExecuting(
  tx: CoreTransaction,
  operation: PendingMintOperation,
  now: number,
): Promise<BeginMintExecutionResult> {
  const executing: ExecutingMintOperation = {
    ...operation,
    state: 'executing',
    updatedAt: now,
    error: undefined,
  };
  await tx.mintOperations.update(executing);
  return { operation: executing, changed: true };
}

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
    await tx.mintOperations.update({ ...current, updatedAt: input.now, error: input.error });
  },
);

/** Whether the quote can fund this operation now, read in the caller's scope. */
async function canReserveMintQuote(
  tx: CoreTransaction,
  operation: PendingMintOperation,
): Promise<boolean> {
  const quote = await tx.mintQuotes.getMintQuote(
    operation.mintUrl,
    operation.method,
    operation.quoteId,
  );
  if (!quote) throw new Error(`Mint quote ${operation.quoteId} was not found`);
  const facts = await tx.mintQuoteClaims.getFacts(operation, {
    excludeOperationId: operation.id,
  });
  const assessment = assessMintQuoteClaimability(quote, claimabilityFacts(facts, operation.amount));
  if (assessment.status === 'invalid')
    throw new Error(`Mint quote ${operation.quoteId} has invalid claimability accounting`);
  return !holdsAtomicQuote(quote, facts) && assessment.status !== 'waiting';
}

function sameOutputData(a: SerializedOutputData, b: SerializedOutputData): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function requireOperation(tx: CoreTransaction, id: string): Promise<MintOperation> {
  const operation = await tx.mintOperations.getById(id);
  if (!operation) throw new Error(`Operation ${id} not found`);
  return operation;
}

function sameRequest(a: Exclude<MintOperation, { state: 'init' }>, b: ExecutingMintOperation) {
  return (
    a.mintUrl === b.mintUrl &&
    a.method === b.method &&
    a.quoteId === b.quoteId &&
    a.unit === b.unit &&
    a.amount.equals(b.amount) &&
    a.pubkey === b.pubkey &&
    a.request === b.request &&
    sameOutputData(a.outputData, b.outputData)
  );
}

function assertMintOutputPlan(operation: PendingOrLaterOperation): void {
  const outputs = operation.outputData.keep;
  const amount = outputs.reduce(
    (sum, output) => sum.add(Amount.from(output.blindedMessage.amount)),
    Amount.zero(),
  );
  if (
    outputs.length === 0 ||
    !amount.equals(operation.amount) ||
    operation.outputData.send.length !== 0 ||
    new Set(outputs.map((output) => output.blindedMessage.id)).size !== 1 ||
    new Set(outputs.map((output) => output.secret)).size !== outputs.length
  ) {
    throw new ProofValidationError('Mint output plan does not match operation amount');
  }
}
