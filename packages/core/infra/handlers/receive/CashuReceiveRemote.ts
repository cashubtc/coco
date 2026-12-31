import { Mint } from '@cashu/cashu-ts';
import { restoreKeepOutputs, submitKeepSwap } from '@core/infra/KeepSwapRemote.ts';
import { createStrictWallet } from '@core/infra/StrictWallet.ts';
import { createKeyChain } from '@core/proofs/KeysetSelection.ts';
import type { MintMetadata } from '@core/mints/MintMetadata.ts';
import type {
  ReceiveRemote,
  ReceiveRemoteSession,
} from '@core/operations/receive/ReceiveRemote.ts';
import type { MintAdapter } from '../../MintAdapter.ts';
import type { MintRequestProvider } from '../../MintRequestProvider.ts';
import { checkProofStates } from '../../ProofState.ts';

/** Submits a persisted request through cashu-ts, without selection, signing, or allocation. */
export class CashuReceiveRemote implements ReceiveRemote {
  constructor(
    private readonly auth: Pick<MintAdapter, 'getAuthProvider'>,
    private readonly requests: Pick<MintRequestProvider, 'getRequestFn'>,
  ) {}

  open(metadata: MintMetadata, unit: string): ReceiveRemoteSession {
    const mintUrl = metadata.mint.mintUrl;
    const mint = new Mint(mintUrl, {
      authProvider: this.auth.getAuthProvider(mintUrl),
      customRequest: this.requests.getRequestFn(mintUrl),
    });
    const wallet = createStrictWallet(mint, { unit });
    wallet.loadMintFromCache(
      metadata.mint.mintInfo,
      createKeyChain(mintUrl, unit, metadata.keysets).cache,
    );
    return {
      receive: (request) => submitKeepSwap(wallet, mintUrl, unit, request),
      checkProofStates: (proofs) => checkProofStates(wallet, proofs, 'Receive'),
      restoreOutputs: (serialized) => restoreKeepOutputs(mint, metadata, unit, serialized),
    };
  }
}
