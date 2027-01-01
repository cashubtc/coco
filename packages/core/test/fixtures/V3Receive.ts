import { sumProofs, type Token } from '@cashu/cashu-ts';
import { ReceiveOpsApi } from '../../api/ReceiveOpsApi.ts';
import { CashuReceiveRemote } from '../../infra/handlers/receive/CashuReceiveRemote.ts';
import type { MintRequestFn } from '../../infra/MintRequestProvider.ts';
import { KeypairP2pkSigner } from '../../keypairs/P2pkSigner.ts';
import { createReceiveOperation } from '../../operations/receive/ReceiveOperation.ts';
import { ReceiveOperationService } from '../../operations/receive/ReceiveOperationService.ts';
import { prepareProofsForReceiving } from '../../proofs/ProofPreparation.ts';
import type { Repositories } from '../../repositories';
import { resolveTokenWithKeysets } from '../../tokens/TokenDecoding.ts';
import { generateSubId } from '../../utils.ts';
import { v3SwapContext } from './V3Swap.ts';

/** Test-only composition below the metadata and token gates. Use the actual Receive lifecycle. */
export function v3ReceiveSession(
  repo: Repositories,
  mintUrl: string,
  request: MintRequestFn,
  loadSeed: () => Promise<Uint8Array>,
) {
  const { transactionRunner, eventBus, adapter, mintMetadataRefresh } = v3SwapContext(repo);
  const signer = new KeypairP2pkSigner(repo.keyRingRepository);
  const service = new ReceiveOperationService({
    transactionRunner,
    eventBus,
    signer,
    loadSeed,
    mintMetadataRefresh,
    operations: repo.receiveOperationRepository,
    mintQueries: repo.mintRepository,
    remote: new CashuReceiveRemote(adapter, { getRequestFn: () => request }),
  });
  async function draft(token: Token | string, operationId: string) {
    const { keysets } = await mintMetadataRefresh.refreshAndCommitIfStale(mintUrl);
    const decoded = resolveTokenWithKeysets(token, keysets);
    const proofs = await prepareProofsForReceiving(decoded, keysets, signer.forPreparation());
    return createReceiveOperation(
      operationId,
      mintUrl,
      { amount: sumProofs(proofs), unit: decoded.unit! },
      proofs,
    );
  }
  return {
    api: new ReceiveOpsApi(service),
    eventBus,
    mintMetadataRefresh,
    service,
    transactionRunner,
    receive: {
      init: (token: Token | string) => draft(token, generateSubId()),
      prepare: service.prepare.bind(service),
      execute: service.execute.bind(service),
      getOperation: service.getOperation.bind(service),
    },
    async prepare(token: Token | string, operationId = 'receive') {
      return service.prepare(await draft(token, operationId));
    },
  };
}
