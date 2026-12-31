import type { OutputDataCreator } from '@cashu/cashu-ts';
import { EventBus, type CoreEvents } from '../../events';
import {
  DefaultSendHandler,
  MeltBolt11Handler,
  MeltHandlerProvider,
  MintAdapter,
  MintBolt11Handler,
  MintBolt12Handler,
  MintHandlerProvider,
  MintOnchainHandler,
  MintRequestProvider,
  P2pkSendHandler,
  SendHandlerProvider,
} from '../../infra';
import { CashuReceiveRemote } from '../../infra/handlers/receive/CashuReceiveRemote.ts';
import { CashuSendRemote } from '../../infra/handlers/send/CashuSendRemote.ts';
import { KeypairDerivation } from '../../keypairs/KeypairDerivation.ts';
import { KeypairP2pkSigner } from '../../keypairs/P2pkSigner.ts';
import { MintScopedLock } from '../../operations/MintScopedLock.ts';
import { OperationIdLock } from '../../operations/OperationIdLock.ts';
import { BatchMintOperationService } from '../../operations/batchMint/BatchMintOperationService.ts';
import { MeltOperationService } from '../../operations/melt/MeltOperationService.ts';
import { MintOperationService } from '../../operations/mint/MintOperationService.ts';
import { MintSwapOperationService } from '../../operations/mintSwap/MintSwapOperationService.ts';
import { ReceiveOperationService } from '../../operations/receive/ReceiveOperationService.ts';
import { SendOperationService } from '../../operations/send/SendOperationService.ts';
import { QuoteLifecycle } from '../../quotes/QuoteLifecycle.ts';
import type { Repositories } from '../../repositories';
import { KeyRingService, MintService, SeedService, WalletService } from '../../services';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';

/**
 * Exercise the coordinators below the public v3 admission gates. The test query reads both
 * versions from the real repositories. Wallet construction still applies its own gate.
 */
export function outputKeysetServices(
  repo: Repositories,
  seed: Uint8Array,
  creator?: OutputDataCreator,
) {
  const transactionRunner = new RepositoryCoreTransactionRunner(repo, creator);
  const eventBus = new EventBus<CoreEvents>();
  const loadSeed = async () => seed;
  const provider = new MintRequestProvider({ disabled: true });
  const mintAdapter = new MintAdapter(provider);
  const mintService = new MintService(repo.mintRepository, repo.keysetRepository, mintAdapter, {
    transactionRunner,
    queries: {
      async getMetadata(mintUrl) {
        const mint = await repo.mintRepository.findMintByUrl(mintUrl);
        if (!mint) return null;
        return { mint, keysets: await repo.keysetRepository.getKeysetsByMintUrl(mintUrl) };
      },
    },
  });
  const walletService = new WalletService(mintService, new SeedService(loadSeed), provider);
  const signer = new KeypairP2pkSigner(repo.keyRingRepository);
  const keyRingService = new KeyRingService(
    repo.keyRingRepository,
    transactionRunner,
    new KeypairDerivation(loadSeed),
    signer,
  );
  const mintHandlerProvider = new MintHandlerProvider({
    bolt11: new MintBolt11Handler(keyRingService),
    bolt12: new MintBolt12Handler(keyRingService),
    onchain: new MintOnchainHandler(keyRingService),
  });
  const meltHandlerProvider = new MeltHandlerProvider({ bolt11: new MeltBolt11Handler() });
  const quoteLifecycle = new QuoteLifecycle({
    mintHandlerProvider,
    meltHandlerProvider,
    mintService,
    walletService,
    mintAdapter,
    eventBus,
    proofRepository: repo.proofRepository,
    mintQuoteRepository: repo.mintQuoteRepository,
    meltQuoteRepository: repo.meltQuoteRepository,
    withMintQuoteTransaction: (fn) =>
      repo.withTransaction(({ mintQuoteRepository }) => fn(mintQuoteRepository)),
  });
  const sourceOperationLock = new OperationIdLock();
  const destinationOperationLock = new OperationIdLock();
  const common = {
    transactionRunner,
    eventBus,
    loadSeed,
    proofQueries: repo.proofRepository,
    mintScopedLock: new MintScopedLock(),
  };
  const quotes = { ...common, quoteLifecycle, mintService, walletService, mintAdapter };
  const swaps = { ...common, mintQueries: repo.mintRepository, mintMetadataRefresh: mintService };
  return {
    runner: transactionRunner,
    eventBus,
    mintService,
    quoteLifecycle,
    wallet: walletService,
    mint: new MintOperationService({
      ...quotes,
      operationIdLock: destinationOperationLock,
      handlerProvider: mintHandlerProvider,
      mintOperationQueries: repo.mintOperationRepository,
    }),
    batch: new BatchMintOperationService({
      ...quotes,
      keyRingService,
      batchMintQueries: repo.batchMint.operationRepository,
    }),
    melt: new MeltOperationService({
      ...quotes,
      operationIdLock: sourceOperationLock,
      handlerProvider: meltHandlerProvider,
      meltOperationQueries: repo.meltOperationRepository,
    }),
    mintSwap: new MintSwapOperationService({
      ...quotes,
      parentQueries: repo.mintSwap.operationRepository,
      sourceQueries: repo.meltOperationRepository,
      destinationQueries: repo.mintOperationRepository,
      keyRingService,
      mintHandlerProvider,
      meltHandlerProvider,
      sourceOperationLock,
      destinationOperationLock,
    }),
    send: new SendOperationService({
      ...swaps,
      operationQueries: repo.sendOperationRepository,
      remote: new CashuSendRemote(mintAdapter, provider),
      handlerProvider: new SendHandlerProvider({
        default: new DefaultSendHandler(),
        p2pk: new P2pkSendHandler(),
      }),
    }),
    receive: new ReceiveOperationService({
      ...swaps,
      operations: repo.receiveOperationRepository,
      signer,
      remote: new CashuReceiveRemote(mintAdapter, provider),
    }),
  };
}
