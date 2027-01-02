import { Amount, isBlsKeyset } from '@cashu/cashu-ts';
import { normalizeUnit } from '../../amounts.ts';
import {
  BatchMintAdmissionError,
  MintQuoteKeyError,
  ProofValidationError,
} from '../../models/Error.ts';
import type { MintQuoteRef } from '../../models/QuoteIdentity.ts';
import { assertOutputProofs } from '../../proofs/OutputProofs.ts';
import { assertUniformMintOutputKeysets, mintOutputPolicy } from '../../proofs/KeysetSelection.ts';
import type { CoreTransaction } from '../../transactions/CoreTransaction.ts';
import { defineTransition } from '../../transactions/Transition.ts';
import { assessMintQuoteClaimability } from '../../models/MintQuoteClaimability.ts';
import type { CoreProof } from '../../types.ts';
import {
  getSecretsFromSerializedOutputData,
  mapProofToCoreProof,
  normalizeMintUrl,
} from '../../utils.ts';
import { hasCurrentMintQuoteCheck } from '../mint/MintQuoteAdmission.ts';
import { assertOrdinaryChildWork } from '../mintSwap/MintSwapTransitions.ts';
import type {
  BatchMintMember,
  BatchMintOperation,
  ExecutingBatchMintOperation,
  FailedBatchMintOperation,
  FinalizedBatchMintOperation,
} from './BatchMintOperation.ts';
import type {
  AdmitBatchMintInput,
  AdmitBatchMintResult,
  ApplyBatchMintResult,
  ApplyBatchMintResultInput,
  DeferBatchMintRecoveryInput,
  FailBatchMintInput,
  FailBatchMintResult,
} from './BatchMintTransitionTypes.ts';

/** Exclude incompatible or reserved quotes before polling and again at allocation. */
export const requireBatchMintMember = defineTransition(
  async (tx, { mintUrl, method, quoteId, unit }: MintQuoteRef & { unit?: string }) => {
    await tx.perform(assertOrdinaryChildWork, {
      kind: 'mint',
      target: { mintUrl, method, quoteId },
      authority: 'resolve',
    });
    const quote = await tx.mintQuotes.getMintQuoteById({ mintUrl, quoteId });
    if (!quote)
      throw new BatchMintAdmissionError(
        'quote_missing',
        `Mint quote ${quoteId} was not found`,
        quoteId,
      );
    if (quote.method !== method)
      throw new BatchMintAdmissionError(
        'mixed_method',
        `Mint quote ${quoteId} uses method ${quote.method}, not ${method}`,
        quoteId,
      );
    if (unit !== undefined && normalizeUnit(quote.unit) !== normalizeUnit(unit))
      throw new BatchMintAdmissionError(
        'mixed_unit',
        `Mint quote ${quoteId} uses unit ${quote.unit}, not ${unit}`,
        quoteId,
      );
    const facts = await tx.mintQuoteClaims.getFacts(quote);
    const { active } = facts;
    if (active && 'quoteId' in active)
      throw new BatchMintAdmissionError(
        'standalone_operation',
        `Mint quote ${quoteId} is claimed by Mint Operation ${active.id} in state ${active.state}`,
        quoteId,
      );
    if (active)
      throw new BatchMintAdmissionError(
        'unclaimable',
        `Mint quote ${quoteId} is reserved`,
        quoteId,
      );
    if (method !== 'bolt11' && !quote.pubkey)
      throw new MintQuoteKeyError(`Mint quote ${quoteId} has no NUT-20 quote key`);
    return { quote, facts };
  },
);

/**
 * Check every member and commit the exact ordered request with its output allocation in one
 * transaction. The executing batch reserves every member until settlement.
 */
export const admitBatchMint = defineTransition<AdmitBatchMintInput, AdmitBatchMintResult>(
  async (tx, input) => {
    const mintUrl = normalizeMintUrl(input.mintUrl);
    const unit = normalizeUnit(input.unit);
    const { method } = input;
    if (input.members.length < 2)
      throw new BatchMintAdmissionError(
        'too_few_members',
        'A Batch Mint Operation needs at least 2 members',
      );
    if (new Set(input.members.map((member) => member.quoteId)).size !== input.members.length)
      throw new BatchMintAdmissionError('duplicate_member', 'Batch Mint members must be unique');
    await tx.mintMetadata.assertTrusted(mintUrl);
    if (await tx.batchMintOperations.getById(input.operationId))
      throw new Error(`Batch Mint Operation ${input.operationId} already exists`);

    const v3 = isBlsKeyset(input.activeKeys.id);
    const members: BatchMintMember[] = [];
    for (const [ordinal, member] of input.members.entries()) {
      const { quoteId } = member;
      const { quote, facts } = await tx.perform(requireBatchMintMember, {
        mintUrl,
        method,
        quoteId,
        unit,
      });
      const assessment = assessMintQuoteClaimability(quote, {
        finalizedAmount: facts.finalizedAmount,
        requestedAmount: member.amount,
      });
      if (assessment.status === 'invalid' && method === 'bolt11' && member.amount)
        throw new BatchMintAdmissionError(
          'amount_mismatch',
          `Mint quote ${quoteId} amount does not match requested amount ${member.amount}`,
          quoteId,
        );
      if (
        assessment.status !== 'claimable' ||
        !assessment.claimAmount ||
        facts.fixedClaimId ||
        !hasCurrentMintQuoteCheck(quote, facts, input.checks?.get(quoteId))
      )
        throw new BatchMintAdmissionError(
          'unclaimable',
          `Mint quote ${quoteId} is not claimable${member.amount ? ` for ${member.amount}` : ''}`,
          quoteId,
        );
      const amount = assessment.claimAmount;
      await tx.mintMetadata.assertCanMint(mintUrl, method, unit, amount);
      const pubkey = quote.pubkey;
      if (pubkey && !(await tx.keypairs.getMintQuoteKey(pubkey)))
        throw new MintQuoteKeyError(`Missing NUT-20 mint quote key for quote ${quoteId}`);
      members.push({
        ordinal,
        quoteId,
        amount,
        // Local issuance can limit the draw, but only the mint's counter belongs in the digest.
        ...(v3 ? { startingAmountIssued: quote.amountIssued } : {}),
        request: quote.request,
        pubkey: pubkey ?? null,
      });
    }

    const allocation = await tx.outputs.allocate({
      mintUrl,
      unit,
      activeKeys: input.activeKeys,
      policy: mintOutputPolicy(members),
      seed: input.seed,
      keepAmount: members.reduce((sum, member) => sum.add(member.amount), Amount.zero()),
      sendAmount: Amount.zero(),
    });
    const operation: ExecutingBatchMintOperation = {
      id: input.operationId,
      mintUrl,
      method,
      unit,
      members,
      outputData: allocation.outputData,
      state: 'executing',
      createdAt: input.now,
      updatedAt: input.now,
    };
    assertBatchMintOutputPlan(operation);
    await tx.batchMintOperations.create(operation);
    // Roll back allocation if an older adapter drops a signing position. Keep the readback
    // separate from the operation exposed to listeners before dispatch.
    const submission = await requireOperation(tx, operation.id);
    if (submission.state !== 'executing' || !sameRequest(submission, operation))
      throw new Error('Batch Mint storage did not preserve the authorized request');
    return { operation, submission, counter: allocation.counter };
  },
);

/** The exact persisted request is enough for recovery even if a member quote is missing. */
export const authorizeBatchMintRecovery = defineTransition<
  { operation: ExecutingBatchMintOperation; saved: boolean },
  boolean
>(async (tx, { operation, saved }) => {
  const current = await requireOperation(tx, operation.id);
  if (current.state !== 'executing' || !sameRequest(current, operation)) return false;
  if (!saved) await tx.mintMetadata.assertTrusted(current.mintUrl);
  for (const { quoteId } of current.members) {
    const ref = { mintUrl: current.mintUrl, method: current.method, quoteId };
    await tx.perform(assertOrdinaryChildWork, { kind: 'mint', target: ref, authority: 'resolve' });
  }
  return true;
});

/**
 * Save the complete validated proof set, attributed only to the batch, and finalize atomically.
 * Remote Mint Quote Accounting is not fabricated; member amounts count as local issuance.
 */
export const applyBatchMintResult = defineTransition<
  ApplyBatchMintResultInput,
  ApplyBatchMintResult
>(async (tx, input) => {
  const current = await requireOperation(tx, input.operation.id);
  if (!sameRequest(current, input.operation))
    throw new Error('Batch Mint result does not match persisted request');
  if (current.state === 'finalized') return { operation: current, proofs: [], changed: false };
  if (current.state !== 'executing')
    throw new Error(`Cannot finalize Batch Mint Operation ${current.id} in state ${current.state}`);
  assertBatchMintOutputPlan(current);
  const candidates = mapProofToCoreProof(current.mintUrl, 'ready', input.proofs, {
    unit: current.unit,
    createdByOperationId: current.id,
  });
  if (new Set(candidates.map((proof) => proof.secret)).size !== candidates.length)
    throw new ProofValidationError('Batch Mint result contains duplicate proofs');
  const saved = await tx.proofs.getProofsBySecrets(
    current.mintUrl,
    getSecretsFromSerializedOutputData(current.outputData).keepSecrets,
  );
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
  const operation: FinalizedBatchMintOperation = {
    ...current,
    state: 'finalized',
    updatedAt: input.now,
    error: undefined,
  };
  await tx.batchMintOperations.update(operation);
  return { operation, proofs: candidates, changed: true };
});

/** Call with initial rejection or ordered empty Restore evidence (ADR-0016); releases reservations. */
export const failBatchMint = defineTransition<FailBatchMintInput, FailBatchMintResult>(
  async (tx, input) => {
    const current = await requireOperation(tx, input.operation.id);
    if (!sameRequest(current, input.operation))
      throw new Error('Batch Mint failure does not match persisted request');
    if (current.state !== 'executing') return { operation: current, changed: false };
    // Independently saved proofs contradict absence, even if only part of the set is local.
    // Recheck in the failure transaction so a concurrent Wallet Restore cannot be overlooked.
    const saved = await tx.proofs.getProofsBySecrets(
      current.mintUrl,
      getSecretsFromSerializedOutputData(current.outputData).keepSecrets,
    );
    if (saved.length > 0) return { operation: current, changed: false };
    const operation: FailedBatchMintOperation = {
      ...current,
      state: 'failed',
      updatedAt: input.now,
      error: input.failure.reason,
      terminalFailure: input.failure,
    };
    await tx.batchMintOperations.update(operation);
    return { operation, changed: true };
  },
);

/** Keep the reservations and exact request after an ambiguous outcome, recording its error. */
export const deferBatchMintRecovery = defineTransition<DeferBatchMintRecoveryInput, void>(
  async (tx, input) => {
    const current = await requireOperation(tx, input.operation.id);
    if (current.state !== 'executing') return;
    if (!sameRequest(current, input.operation))
      throw new Error('Batch Mint recovery does not match persisted request');
    await tx.batchMintOperations.update({ ...current, updatedAt: input.now, error: input.error });
  },
);

async function requireOperation(tx: CoreTransaction, id: string): Promise<BatchMintOperation> {
  const operation = await tx.batchMintOperations.getById(id);
  if (!operation) throw new Error(`Batch Mint Operation ${id} not found`);
  return operation;
}

function sameRequest(a: BatchMintOperation, b: BatchMintOperation): boolean {
  return (
    a.id === b.id &&
    a.mintUrl === b.mintUrl &&
    a.method === b.method &&
    a.unit === b.unit &&
    a.members.length === b.members.length &&
    a.members.every((member, index) => {
      const other = b.members[index]!;
      return (
        member.ordinal === other.ordinal &&
        member.quoteId === other.quoteId &&
        member.amount.equals(other.amount) &&
        member.startingAmountIssued?.toBigInt() === other.startingAmountIssued?.toBigInt() &&
        member.request === other.request &&
        member.pubkey === other.pubkey
      );
    }) &&
    JSON.stringify(a.outputData) === JSON.stringify(b.outputData)
  );
}

function assertBatchMintOutputPlan(operation: BatchMintOperation): void {
  assertUniformMintOutputKeysets(operation.outputData, mintOutputPolicy(operation.members));
  const outputs = operation.outputData.keep;
  const outputAmount = outputs.reduce(
    (sum, output) => sum.add(Amount.from(output.blindedMessage.amount)),
    Amount.zero(),
  );
  const memberAmount = operation.members.reduce(
    (sum, member) => sum.add(member.amount),
    Amount.zero(),
  );
  if (
    outputs.length === 0 ||
    !outputAmount.equals(memberAmount) ||
    operation.outputData.send.length !== 0 ||
    new Set(outputs.map((output) => output.secret)).size !== outputs.length
  ) {
    throw new ProofValidationError('Batch Mint output plan does not match member amounts');
  }
}
