import type { MeltMethodRemoteState } from './MeltMethodHandler.ts';
import type { MeltOperationState } from './MeltOperation.ts';

/** The canonical quote changed before the transaction could release the Melt's proofs. */
export class MeltNonPaymentContradictedError extends Error {
  constructor(
    readonly operationState: MeltOperationState,
    readonly quoteState: Exclude<MeltMethodRemoteState, 'UNPAID'>,
  ) {
    super('Melt non-payment evidence is stale or contradicted by the canonical quote');
  }
}
