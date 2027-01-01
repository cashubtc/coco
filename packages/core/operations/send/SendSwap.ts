import { type Amount, isBlsKeyset, sumProofs, type Proof } from '@cashu/cashu-ts';
import { ProofValidationError, SendOperationConflictError } from '@core/models/Error.ts';
import { assertBearerAuthority } from '@core/proofs/SpendInfo.ts';
import {
  getProofStateInputsFromSerializedOutputs,
  type SerializedOutputData,
} from '@core/utils.ts';
import {
  signSwapWitnesses,
  swapPreview,
  swapWireInput,
  withSwapWitnesses,
  type SwapWitnesses,
} from '../Swap.ts';
import type {
  PreparedOrLaterOperation,
  PreparedSendOperation,
  RollingBackSendOperation,
  SendSwapPlan,
} from './SendOperation.ts';
import { sameProofSet } from './SendValidation.ts';

type UnsignedOperation = PreparedSendOperation | RollingBackSendOperation;

export interface SendAuthorization {
  expected: UnsignedOperation;
  fee: Amount;
  inputs: Proof[];
  witnesses: SwapWitnesses;
}

export function assertSendOutputs(outputs: SerializedOutputData, inputs: Proof[]): void {
  const needsSignature = inputs.some(({ id }) => isBlsKeyset(id));
  const planned = [...outputs.keep, ...outputs.send];
  if (!needsSignature && !planned.some(({ blindedMessage }) => isBlsKeyset(blindedMessage.id)))
    return;
  const secrets = new Set<string>();
  for (const [index, proof] of getProofStateInputsFromSerializedOutputs(planned).entries()) {
    if (secrets.has(proof.secret)) throw new ProofValidationError('Duplicate Send output secret');
    secrets.add(proof.secret);
    assertBearerAuthority({ ...proof, spend_info: planned[index]!.spendInfo });
  }
}

/** Proof queries can return rows in storage order. Only the persisted input order is signed. */
export async function signSendSwap(
  expected: UnsignedOperation,
  stored: Proof[],
): Promise<SendAuthorization | undefined> {
  if (!stored.some(({ id }) => isBlsKeyset(id))) return;
  const plan = expected.state === 'rolling_back' ? expected.reclaimData : expected;
  if (
    !plan?.outputData ||
    plan.outputData.witnesses !== (expected.state === 'rolling_back' ? null : undefined)
  )
    throw new ProofValidationError('Send has no unsigned Swap plan');
  const bySecret = new Map(stored.map((proof) => [proof.secret, proof]));
  const inputs = plan.inputProofSecrets.map((secret) => {
    const proof = bySecret.get(secret);
    if (!proof) throw new ProofValidationError('Missing Send input proof');
    assertBearerAuthority(proof);
    return proof;
  });
  const preview = swapPreview(inputs, plan.outputData);
  const validAmounts =
    expected.state === 'prepared'
      ? preview.sendTotal.equals(expected.amount) &&
        preview.fees.equals(expected.fee) &&
        sumProofs(inputs).equals(expected.inputAmount)
      : preview.sendOutputs?.length === 0;
  if (!validAmounts) throw new ProofValidationError('Invalid Send Swap amounts');
  const witnesses = await signSwapWitnesses(expected.mintUrl, expected.unit, preview);
  return { expected, inputs, fee: preview.fees, witnesses };
}

/** Compare both ordered requests, independent of lifecycle timestamps or a later recovery claim. */
export function assertSameSendRequest(
  current: PreparedOrLaterOperation,
  expected: PreparedOrLaterOperation,
): void {
  if (
    current.id !== expected.id ||
    current.mintUrl !== expected.mintUrl ||
    current.unit !== expected.unit ||
    current.method !== expected.method ||
    current.needsSwap !== expected.needsSwap ||
    current.executionMemo !== expected.executionMemo ||
    !current.amount.equals(expected.amount) ||
    !current.inputAmount.equals(expected.inputAmount) ||
    !current.fee.equals(expected.fee) ||
    JSON.stringify(current.inputProofSecrets) !== JSON.stringify(expected.inputProofSecrets) ||
    JSON.stringify(current.outputData) !== JSON.stringify(expected.outputData) ||
    JSON.stringify(current.reclaimData) !== JSON.stringify(expected.reclaimData)
  )
    throw new SendOperationConflictError(current.id);
}

export function signedSendPlan(
  current: UnsignedOperation,
  plan: SendSwapPlan,
  authorization: SendAuthorization,
  fee: Amount,
  owned: Proof[],
): SendSwapPlan {
  const { expected } = authorization;
  assertSameSendRequest(current, expected);
  if (
    current.state !== expected.state ||
    (current.revision ?? 0) !== (expected.revision ?? 0) ||
    !fee.equals(authorization.fee) ||
    !sameProofSet(owned, authorization.inputs)
  )
    throw new SendOperationConflictError(current.id);
  return { ...plan, witnesses: authorization.witnesses };
}

/** Rebuild the request from the owned proofs in inputProofSecrets order, including on replay. */
export function sendSwapInputs(plan: SendSwapPlan, owned: Proof[]): Proof[] {
  const inputs = withSwapWitnesses(owned, plan.witnesses);
  return plan.witnesses ? inputs.map(swapWireInput) : inputs;
}
