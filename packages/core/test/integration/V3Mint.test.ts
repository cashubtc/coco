import { execFileSync } from 'node:child_process';
import { sumProofs } from '@cashu/cashu-ts';
import { expect, it } from 'bun:test';
import { BatchMintOpsApi } from '../../api/BatchMintOpsApi.ts';
import { MintOpsApi } from '../../api/MintOpsApi.ts';
import { MintQuoteApi } from '../../api/QuoteApi.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import { fromMintKeyset } from '../../proofs/KeysetValidation.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { outputKeysetServices } from '../fixtures/OutputKeysetHarness.ts';

// The mixed fixture enables on-chain deposits only for the sat profile.
if (
  process.env.MINT_PROFILE === 'mixed' &&
  (!process.env.CUSTOM_UNIT || process.env.CUSTOM_UNIT === 'sat')
) {
  it('Coco v3 Mint locks a BOLT11 invoice and authorizes successive on-chain draws at CDK', async () => {
    const mintUrl = process.env.MINT_URL!;
    const rotate = (version: 'v2' | 'v3') =>
      execFileSync(process.env.MINT_ROTATE_CMD!, [version], {
        env: { ...process.env, CUSTOM_UNIT: 'sat' },
      });
    const repo = new MemoryRepositories();
    await repo.init();
    const services = outputKeysetServices(repo, crypto.getRandomValues(new Uint8Array(64)));
    const quotes = new MintQuoteApi(services.quoteLifecycle);
    const mint = new MintOpsApi(services.mint, new BatchMintOpsApi(services.batch));
    try {
      const adapter = new MintAdapter(new MintRequestProvider({ disabled: true }));
      const before = await adapter.fetchMintMetadata(mintUrl, []);
      await services.runner.run((tx) =>
        tx.mintMetadata.applyObservation(before, { trustNewMint: true }),
      );
      const wallet = await services.wallet.getWallet(mintUrl, 'sat');
      // Load CDK's rotated keyset below the public admission gates.
      rotate('v3');
      await wallet.loadMint(true);
      const active = wallet.getKeyset();
      expect(active.id).toStartWith('02');
      await repo.keysetRepository.addKeyset(
        fromMintKeyset(mintUrl, active.toMintKeyset(), active.keys),
      );

      for (const method of ['bolt11', 'onchain'] as const) {
        const quote = await quotes.create(
          method === 'bolt11' ? { mintUrl, method, amount: 8 } : { mintUrl, method },
        );
        expect(quote.pubkey).toBeTruthy();
        let funded = await quotes.refresh(quote);
        for (let i = 0; i < 75 && funded.amountPaid.lessThan(8); i++) {
          await Bun.sleep(200);
          funded = await quotes.refresh(quote);
        }
        expect(funded.amountPaid.greaterThanOrEqual(8)).toBe(true);
        let issued = 0;
        for (const amount of method === 'bolt11' ? [8] : [3, 4]) {
          const pending = await mint.prepare({ quote, amount });
          expect(pending.outputData.keep.every((o) => o.blindedMessage.id === active.id)).toBe(
            true,
          );
          const result = await mint.execute(pending);
          expect(result.state).toBe('finalized');
          if (result.state === 'finalized')
            expect(result.startingAmountIssued?.toNumber()).toBe(
              method === 'bolt11' ? undefined : issued,
            );
          issued += amount;
        }
      }
      expect(sumProofs(await repo.proofRepository.getAvailableProofs(mintUrl)).toNumber()).toBe(15);
    } finally {
      await services.mintSwap.dispose();
      rotate('v2');
    }
  }, 60_000);
}
