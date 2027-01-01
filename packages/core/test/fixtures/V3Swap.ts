import { SendOpsApi } from '../../api/SendOpsApi.ts';
import { EventBus, type CoreEvents } from '../../events';
import { CashuSendRemote } from '../../infra/handlers/send/CashuSendRemote.ts';
import { DefaultSendHandler, SendHandlerProvider } from '../../infra/handlers/send';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider, type MintRequestFn } from '../../infra/MintRequestProvider.ts';
import type { Logger } from '../../logging/Logger.ts';
import { SendOperationService } from '../../operations/send/SendOperationService.ts';
import type { Repositories } from '../../repositories';
import { MintService } from '../../services/MintService.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';

/** Read fixture keysets below the metadata gate without changing production admission. */
export function v3SwapContext(repo: Repositories) {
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
  return { transactionRunner, eventBus, adapter, mintMetadataRefresh };
}

export function v3SendSession(
  repo: Repositories,
  request: MintRequestFn,
  loadSeed: () => Promise<Uint8Array>,
  logger?: Logger,
) {
  const { adapter, ...context } = v3SwapContext(repo);
  const api = new SendOpsApi(
    new SendOperationService({
      ...context,
      loadSeed,
      logger,
      operationQueries: repo.sendOperationRepository,
      proofQueries: repo.proofRepository,
      mintQueries: repo.mintRepository,
      remote: new CashuSendRemote(adapter, { getRequestFn: () => request }),
      handlerProvider: new SendHandlerProvider({ default: new DefaultSendHandler() }),
    }),
  );
  return { api, eventBus: context.eventBus };
}
