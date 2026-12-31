import { Amount, isBlsKeyset, sumProofs, type Proof } from '@cashu/cashu-ts';
import { ProofValidationError, SendOperationConflictError } from '@core/models/Error.ts';
import { assertBearerAuthority } from '@core/proofs/SpendInfo.ts';
import {
  getProofStateInputsFromSerializedOutputs,
  type SerializedOutputData,
} from '@core/utils.ts';
import { signSwapInputs, swapPreview, swapWireInput } from '../Swap.ts';
import type {
  PreparedOrLaterOperation,
  PreparedSendOperation,
  RollingBackSendOperation,
  SendSwapPlan,
  SignedSendInputs,
} from './SendOperation.ts';

type UnsignedOperation = PreparedSendOperation | RollingBackSendOperation;

export interface SendAuthorization {
  expected: UnsignedOperation;
  fee: Amount;
  signed: SignedSendInputs;
}

/** Commit the need for signing alongside the allocation, before any signing attempt. */
export function sendSwapPlan(outputs: SerializedOutputData, inputs: Proof[]): SendSwapPlan {
  const needsSignature = inputs.some(({ id }) => isBlsKeyset(id));
  const planned = [...outputs.keep, ...outputs.send];
  if (!needsSignature && !planned.some(({ blindedMessage }) => isBlsKeyset(blindedMessage.id)))
    return outputs;
  const secrets = new Set<string>();
  for (const [index, proof] of getProofStateInputsFromSerializedOutputs(planned).entries()) {
    if (secrets.has(proof.secret)) throw new ProofValidationError('Duplicate Send output secret');
    secrets.add(proof.secret);
    assertBearerAuthority({ ...proof, spend_info: planned[index]!.spendInfo });
  }
  return needsSignature ? { ...outputs, authorization: 'required' } : outputs;
}

/** Proof queries can return rows in storage order. Only the persisted input order is signed. */
export async function signSendSwap(
  expected: UnsignedOperation,
  stored: Proof[],
): Promise<SendAuthorization> {
  const plan = expected.state === 'rolling_back' ? expected.reclaimData : expected;
  if (plan?.outputData?.authorization !== 'required')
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
  const signed = await signSwapInputs(expected.mintUrl, expected.unit, preview);
  return {
    expected,
    fee: preview.fees,
    signed: {
      inputs: signed.map((proof) => ({
        ...swapWireInput(proof),
        amount: proof.amount.toString(),
      })),
    },
  };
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

export function authorizeSendPlan(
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
    plan.authorization !== 'required' ||
    !fee.equals(authorization.fee)
  )
    throw new SendOperationConflictError(current.id);
  owned.forEach(assertBearerAuthority);
  return { ...plan, authorization: authorization.signed };
}

/** Recheck the ordered inputs against owned rows. A replay never falls back to fresh signing. */
export function authorizedSendInputs(plan: SendSwapPlan, owned: Proof[]): Proof[] {
  const authorization = plan.authorization;
  if (!authorization && !owned.some(({ id }) => isBlsKeyset(id))) return owned;
  if (
    !authorization ||
    authorization === 'required' ||
    authorization.inputs.length !== owned.length
  )
    throw new ProofValidationError('Missing persisted Send authorization');
  return owned.map((proof, index) => {
    const input = authorization.inputs[index]!;
    if (
      input.secret !== proof.secret ||
      input.id !== proof.id ||
      input.C !== proof.C ||
      !Amount.from(input.amount).equals(proof.amount) ||
      (!isBlsKeyset(input.id) && JSON.stringify(input.witness) !== JSON.stringify(proof.witness))
    )
      throw new ProofValidationError('Send authorization does not match owned inputs');
    return swapWireInput({ ...input, amount: proof.amount });
  });
}
