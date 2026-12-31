import type { Proof, ProofState } from '@cashu/cashu-ts';
import type { MintMetadata } from '@core/mints/MintMetadata.ts';
import type { ProofStateInput, SerializedOutputData } from '@core/utils.ts';
import type { KeepSwapRequest } from '../KeepSwap.ts';
import type { SwapTransportRequest } from './SendTransitionTypes.ts';

/** A mint-and-unit-scoped protocol client. It has no Wallet persistence authority. */
export interface SendRemoteSession {
  swap(request: SwapTransportRequest): Promise<{ keep: Proof[]; send: Proof[] }>;
  checkProofStates(proofs: ProofStateInput[]): Promise<ProofState[]>;
  /** With `requireComplete`, an empty result means the mint signed none of the outputs. */
  restoreOutputs(
    outputData: SerializedOutputData,
    options?: { requireComplete?: boolean },
  ): Promise<Proof[]>;
  reclaim(request: KeepSwapRequest): Promise<Proof[]>;
}

export interface SendRemote {
  open(metadata: MintMetadata, unit: string): SendRemoteSession;
}
