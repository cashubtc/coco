import { sumProofs, type Token } from '@cashu/cashu-ts';
import { ReceiveOpsApi } from '../../api/ReceiveOpsApi.ts';
import { EventBus, type CoreEvents } from '../../events';
import { CashuReceiveRemote } from '../../infra/handlers/receive/CashuReceiveRemote.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider, type MintRequestFn } from '../../infra/MintRequestProvider.ts';
import { KeypairP2pkSigner } from '../../keypairs/P2pkSigner.ts';
import { createReceiveOperation } from '../../operations/receive/ReceiveOperation.ts';
import { ReceiveOperationService } from '../../operations/receive/ReceiveOperationService.ts';
import { prepareProofsForReceiving } from '../../proofs/ProofPreparation.ts';
import type { Repositories } from '../../repositories';
import { MintService } from '../../services/MintService.ts';
import { resolveTokenWithKeysets } from '../../tokens/TokenDecoding.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';

/** Test-only composition below the metadata and token gates. Use the actual Receive lifecycle. */
export function v3ReceiveSession(
  repo: Repositories,
  mintUrl: string,
  request: MintRequestFn,
  loadSeed: () => Promise<Uint8Array>,
) {
  const transactionRunner = new RepositoryCoreTransactionRunner(repo);
  const eventBus = new EventBus<CoreEvents>();
  const adapter = new MintAdapter(new MintRequestProvider({ disabled: true }));
  const mintMetadataRefresh = new MintService(repo.mintRepository, repo.keysetRepository, adapter, {
    transactionRunner,
    queries: {
      async getMetadata(url) {
        return {
          mint: await repo.mintRepository.getMintByUrl(url),
          keysets: await repo.keysetRepository.getKeysetsByMintUrl(url),
        };
      },
    },
  });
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
  return {
    api: new ReceiveOpsApi(service),
    eventBus,
    async prepare(token: Token | string, operationId = 'receive') {
      const { keysets } = await mintMetadataRefresh.refreshAndCommitIfStale(mintUrl);
      const decoded = resolveTokenWithKeysets(token, keysets);
      const proofs = await prepareProofsForReceiving(decoded, keysets, signer.forPreparation());
      return service.prepare(
        createReceiveOperation(
          operationId,
          mintUrl,
          { amount: sumProofs(proofs), unit: decoded.unit! },
          proofs,
        ),
      );
    },
  };
}
