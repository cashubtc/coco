import type { ProofState, Wallet } from '@cashu/cashu-ts';
import { ProofValidationError } from '@core/models/Error.ts';
import { assertProofStateInput, isValidCheckState, type ProofStateInput } from '@core/utils.ts';

/** cashu-ts batches by Y and restores input order. Keep private proof fields out of the call. */
export async function checkProofStates(
  wallet: Pick<Wallet, 'checkProofsStates'>,
  proofs: readonly ProofStateInput[],
  operation?: 'Receive' | 'Send',
): Promise<ProofState[]> {
  if (!proofs.length) return [];
  const inputs = proofs.map((proof) => {
    assertProofStateInput(proof);
    return { id: proof.id, secret: proof.secret };
  });
  const states = await wallet.checkProofsStates(inputs);
  if (
    !Array.isArray(states) ||
    states.length !== proofs.length ||
    states.some((s) => !isValidCheckState(s?.state))
  )
    throw new ProofValidationError(
      operation ? `Invalid ${operation} proof-state evidence` : 'Malformed state check',
    );
  return states;
}
