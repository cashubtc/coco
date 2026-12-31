import {
  Mint,
  normalizeProofAmounts,
  type OutputDataCreator,
  type OutputDataLike,
} from '@cashu/cashu-ts';
import { restoreKeepOutputs, submitKeepSwap } from '@core/infra/KeepSwapRemote.ts';
import { createStrictWallet } from '@core/infra/StrictWallet.ts';
import type { MintMetadata } from '@core/mints/MintMetadata.ts';
import { ProofValidationError } from '@core/models/Error.ts';
import type { SendRemote, SendRemoteSession } from '@core/operations/send/SendRemote.ts';
import { createKeyChain } from '@core/proofs/KeysetSelection.ts';
import { deserializeOutputData } from '@core/utils.ts';
import type { MintAdapter } from '../../MintAdapter.ts';
import type { MintRequestProvider } from '../../MintRequestProvider.ts';
import { checkProofStates } from '../../ProofState.ts';
import { restoreOutputProofs } from '../../ProofRestore.ts';

/** Protocol effects and unblinding. No Services, repositories, transactions, or event publisher. */
export class CashuSendRemote implements SendRemote {
  constructor(
    private readonly mint: Pick<MintAdapter, 'getAuthProvider'>,
    private readonly requests: Pick<MintRequestProvider, 'getRequestFn'>,
    private readonly outputDataCreator?: OutputDataCreator,
  ) {}

  open(metadata: MintMetadata, unit: string): SendRemoteSession {
    const mintUrl = metadata.mint.mintUrl;
    const wallet = createStrictWallet(
      new Mint(mintUrl, {
        customRequest: this.requests.getRequestFn(mintUrl),
        authProvider: this.mint.getAuthProvider(mintUrl),
      }),
      {
        unit,
        outputDataCreator: this.outputDataCreator,
        // Send preparation already committed these inputs. Preserve their order on every replay.
        selectProofs: (proofs) => ({ keep: [], send: normalizeProofAmounts(proofs) }),
      },
    );
    wallet.loadMintFromCache(
      metadata.mint.mintInfo,
      createKeyChain(mintUrl, unit, metadata.keysets).cache,
    );
    return {
      swap: (request) => {
        const data = deserializeOutputData(request.outputData);
        const keysetId = getOutputKeysetId([...data.keep, ...data.send]);
        return wallet.send(
          request.amount,
          request.inputProofs,
          { keysetId },
          {
            send: { type: 'custom', data: data.send },
            keep: { type: 'custom', data: data.keep },
          },
        );
      },
      checkProofStates: (proofs) => checkProofStates(wallet, proofs, 'Send'),
      restoreOutputs: async (outputs, options) => {
        if (!options?.requireComplete)
          return restoreOutputProofs(wallet, metadata.keysets, unit, outputs);
        // Only reclaim uses strict Restore. A partial or spent result cannot prove non-issuance.
        const restored = await restoreKeepOutputs(wallet.mint, metadata, unit, outputs);
        if (!restored.length) return [];
        if (restored.length !== outputs.keep.length)
          throw new ProofValidationError('Restore returned an incomplete output set');
        const states = await checkProofStates(wallet, restored, 'Send');
        if (states.some((state) => state.state !== 'UNSPENT'))
          throw new ProofValidationError('Restored outputs are not all confirmed unspent');
        return restored;
      },
      reclaim: (request) => submitKeepSwap(wallet, mintUrl, unit, request),
    };
  }
}

/** Pin unblinding to the committed output plan, even if the wallet now prefers another keyset. */
function getOutputKeysetId(outputs: readonly OutputDataLike[]): string {
  const keysetId = outputs[0]?.blindedMessage.id;
  if (!keysetId || outputs.some((output) => output.blindedMessage.id !== keysetId)) {
    throw new ProofValidationError('Send outputs must specify a single non-empty keyset id');
  }
  return keysetId;
}
