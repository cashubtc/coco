import { Amount } from '@cashu/cashu-ts';
import { assertSameUnit, normalizeUnit } from '@core/amounts.ts';
import {
  MintQuoteKeyError,
  MintQuoteValidationError,
  ProofValidationError,
} from '@core/models/Error.ts';
import { getMintQuoteAmount, type MintQuote } from '@core/models/MintQuote.ts';
import { assessMintQuoteClaimability } from '@core/models/MintQuoteClaimability.ts';
import {
  canReplaceMint,
  isDefinitiveKeysetRejection,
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
import { sameSpendInfo } from '@core/proofs/SpendInfo.ts';
import { hasSameMintQuoteOwnership } from '@core/quotes/MintQuoteOwnership.ts';
import {
  assertUniformMintOutputKeysets,
  getOutputKeysetIds,
  mintOutputPolicy,
} from '@core/proofs/KeysetSelection.ts';
import { mapProofToCoreProof, normalizeMintUrl, type SerializedOutput } from '@core/utils.ts';
import type { CoreProof } from '@core/types.ts';
import type { CoreTransaction } from '../../transactions/CoreTransaction.ts';
import { defineTransition } from '../../transactions/Transition.ts';
import {
  assessMintQuoteClaim,
  claimabilityFacts,
  holdsAtomicQuote,
} from '../../transactions/mintQuoteClaims/ScopedMintQuoteClaims.ts';
import type {
  AdmitMintInput,
  AdmitMintResult,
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

/**
 * Admit exactly one new standalone claim. The coordinator checks ordinary authority over the
 * quote in this same scope. The executing row itself reserves the amount until local settlement.
 */
export const admitMint = defineTransition<AdmitMintInput, AdmitMintResult>(async (tx, input) => {
  const { operationId, method, quoteId } = input;
  const mintUrl = normalizeMintUrl(input.mintUrl);
  if (
    (await tx.mintOperations.getById(operationId)) ||
    (await tx.batchMintOperations.getById(operationId)) ||
    (await tx.mintSwapOperations.getByChild('mint', operationId))
  )
    throw new Error(`Mint operation ID ${operationId} is already in use`);

  const quote = await tx.mintQuotes.getMintQuote(mintUrl, method, quoteId);
  if (!quote)
    throw new MintQuoteValidationError(`Mint quote ${quoteId} for ${method} was not found`);
  assertSameUnit(quote.unit, input.unit, `Mint quote ${quoteId}`);
  const facts = await tx.mintQuoteClaims.getFacts(quote);
  const assessment = assessMintQuoteClaim(quote, facts, input.amount);
  const amount = assessment.claimAmount;
  if (assessment.status !== 'claimable' || !amount || amount.isZero())
    throw new MintQuoteValidationError(
      `Mint quote ${quoteId} is not claimable for the requested amount`,
    );
  if (method === 'bolt11') {
    // Keep an earlier prepared plan or non-replaceable failure authoritative during the transition.
    const sibling = facts.standaloneOperations.find((op) => !canReplaceMint(op));
    if (sibling)
      throw new MintQuoteValidationError(
        `Mint quote ${quoteId} is already tracked by operation ${sibling.id}`,
      );
  }
  await tx.mintMetadata.assertCanMint(mintUrl, method, quote.unit, amount);
  const { plan, counter, quoteKey } = await allocateMint(tx, quote, { ...input, amount });
  const operation: ExecutingMintOperation = { ...plan, state: 'executing' };
  assertMintOutputPlan(operation);
  await tx.mintOperations.create(operation);
  return { operation, submission: { quote, quoteKey }, counter };
});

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
      // Only a proven keyset rejection allows replacing this fixed quote’s output plan.
      const sibling = facts.standaloneOperations.find(
        (op) => op.id !== input.operationId && !canReplaceMint(op),
      );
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
    const { plan, counter } = await allocateMint(tx, quote, input);
    const operation: PendingMintOperation = {
      ...plan,
      methodData: existing?.methodData ?? plan.methodData,
      createdAt: existing?.createdAt ?? plan.createdAt,
      state: 'pending',
    };
    assertMintOutputPlan(operation);
    if (existing) await tx.mintOperations.update(operation);
    else await tx.mintOperations.create(operation);
    return { operation, counter, changed: true };
  },
);

/** Allocate only after the caller has established authority and the exact claim amount. */
async function allocateMint(tx: CoreTransaction, quote: MintQuote, input: PrepareMintInput) {
  const { mintUrl, pubkey } = quote;
  const unit = normalizeUnit(quote.unit);
  const quoteKey = pubkey ? await tx.keypairs.getMintQuoteKey(pubkey) : undefined;
  if ((quote.method !== 'bolt11' || pubkey) && !quoteKey) {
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
  const plan = {
    id: input.operationId,
    mintUrl,
    method: input.method,
    methodData: {},
    quoteId: quote.quoteId,
    amount: input.amount,
    unit,
    request: quote.request,
    expiry: quote.expiry,
    pubkey,
    outputData: allocation.outputData,
    createdAt: input.now,
    updatedAt: input.now,
  };
  return { plan, counter: allocation.counter, quoteKey: quoteKey ?? undefined };
}

/**
 * Ordinary issuance requires current trust before reserving paid quote value. If committed mint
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
  const reservation = await tx.perform(reserveMintQuoteForExecution, input);
  if (!reservation.inactiveKeysetIds) return reservation;
  return tx.perform(failMint, {
    operation,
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
 * Reserve claimable value for the exact persisted output plan in the caller's scope.
 * The caller must authorize issuance in that scope: ordinary execution requires trust;
 * a funded Mint Swap validates its paid source and exact destination child instead.
 */
export const reserveMintQuoteForExecution = defineTransition<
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
  const facts = await tx.mintQuoteClaims.getFacts(operation, {
    excludeOperationId: operation.id,
  });
  const assessment = assessMintQuoteClaimability(quote, claimabilityFacts(facts, operation.amount));
  if (assessment.status === 'invalid')
    throw new Error(`Mint quote ${operation.quoteId} has invalid claimability accounting`);
  if (holdsAtomicQuote(quote, facts) || assessment.status === 'waiting') return 'waiting';
  return assessment.status;
}

/** Exact output proofs and finalized issuance commit together. Remote accounting is not fabricated. */
export const applyMintResult = defineTransition<ApplyMintResultInput, ApplyMintResult>(
  async (tx, input) => {
    const current = await requireOperation(tx, input.operation.id);
    if (current.state === 'init' || !sameRequest(current, input.operation))
      throw new Error('Mint result does not match persisted request');
    if (current.state === 'finalized') return { operation: current, inserted: [], changed: false };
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
    const inserted = await tx.proofs.saveCreated(current.mintUrl, proofs);
    const operation: FinalizedMintOperation = {
      ...current,
      state: 'finalized',
      updatedAt: input.now,
      error: undefined,
    };
    await tx.mintOperations.update(operation);
    return { operation, inserted, changed: true };
  },
);

/** Only an unsubmitted plan or a definitive rejection of the first submission can release value. */
export const failMint = defineTransition<FailMintInput, FailMintResult>(async (tx, input) => {
  const current = await requireOperation(tx, input.operation.id);
  if (current.state === 'init' || !sameRequest(current, input.operation))
    throw new Error('Mint failure does not match persisted request');
  if (isTerminalOperation(current)) return { operation: current, changed: false };
  if (current.state !== input.operation.state)
    throw new Error(`Cannot fail operation ${current.id} in state ${current.state}`);
  let failure;
  if ('initialRejection' in input) {
    if (current.state !== 'executing' || !isDefinitiveKeysetRejection(input.initialRejection.code))
      throw new Error('Mint rejection does not establish non-issuance');
    // Even partial evidence from an independent Wallet Restore contradicts non-issuance.
    const saved = await tx.proofs.getProofsBySecrets(
      current.mintUrl,
      getOutputProofSecrets(current),
    );
    if (saved.length) return { operation: current, changed: false };
    failure = { ...input.initialRejection, retryable: true, observedAt: input.now };
  } else {
    failure = input.failure;
  }
  const operation: FailedMintOperation = {
    ...current,
    state: 'failed',
    updatedAt: input.now,
    error: failure.reason,
    terminalFailure: failure,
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
export const deferMintRecovery = defineTransition<DeferMintRecoveryInput, MintOperation>(
  async (tx, input) => {
    const current = await requireOperation(tx, input.operation.id);
    if (current.state !== 'executing') return current;
    if (!sameRequest(current, input.operation))
      throw new Error('Mint recovery does not match persisted request');
    const operation = { ...current, updatedAt: input.now, error: input.error };
    await tx.mintOperations.update(operation);
    return operation;
  },
);

async function requireOperation(tx: CoreTransaction, id: string): Promise<MintOperation> {
  const operation = await tx.mintOperations.getById(id);
  if (!operation) throw new Error(`Operation ${id} not found`);
  return operation;
}

function sameRequest(a: PendingOrLaterOperation, b: PendingOrLaterOperation) {
  return (
    a.mintUrl === b.mintUrl &&
    a.method === b.method &&
    a.quoteId === b.quoteId &&
    a.unit === b.unit &&
    a.amount.equals(b.amount) &&
    a.pubkey === b.pubkey &&
    a.request === b.request &&
    sameOutputs(a.outputData.keep, b.outputData.keep) &&
    sameOutputs(a.outputData.send, b.outputData.send)
  );
}

/** Output order is part of the request. An adapter may store object properties in any order. */
function sameOutputs(left: SerializedOutput[], right: SerializedOutput[]): boolean {
  return (
    left.length === right.length &&
    left.every((output, index) => {
      const other = right[index]!;
      return (
        output.blindedMessage.id === other.blindedMessage.id &&
        output.blindedMessage.amount === other.blindedMessage.amount &&
        output.blindedMessage.B_ === other.blindedMessage.B_ &&
        output.blindingFactor === other.blindingFactor &&
        output.secret === other.secret &&
        output.ephemeralE === other.ephemeralE &&
        sameSpendInfo(output.spendInfo, other.spendInfo)
      );
    })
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
