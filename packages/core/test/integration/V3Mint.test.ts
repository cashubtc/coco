import { sumProofs } from '@cashu/cashu-ts';
import { expect, it, spyOn } from 'bun:test';
import { BatchMintOpsApi } from '../../api/BatchMintOpsApi.ts';
import { MintOpsApi } from '../../api/MintOpsApi.ts';
import { MintQuoteApi } from '../../api/QuoteApi.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import { fromMintKeyset } from '../../proofs/KeysetValidation.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { testMintKeypairs, testMintKeysetId } from '../fixtures/MintMetadata.ts';
import { outputKeysetServices } from '../fixtures/OutputKeysetHarness.ts';
import { rotate } from '../fixtures/V3Mint.ts';

const profile = process.env.MINT_PROFILE;
// CDK enables on-chain deposits only for the sat profile.
if (
  (profile === 'mixed' || profile === 'v3') &&
  (!process.env.CUSTOM_UNIT || process.env.CUSTOM_UNIT === 'sat')
) {
  it('Coco v3 Mint and Batch Mint sign all three methods and retain a stale CDK replay', async () => {
    const mintUrl = process.env.MINT_URL!;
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
      // Wallet construction still needs a legacy cache entry. On v3-only CDK supply a
      // retired test keyset, then load the real signing keys below the public gates.
      if (profile === 'v3') {
        await repo.keysetRepository.addKeyset({
          mintUrl,
          id: testMintKeysetId(),
          unit: 'sat',
          active: false,
          feePpk: 0,
          keypairs: testMintKeypairs,
        });
      }
      const wallet = await services.wallet.getWallet(mintUrl, 'sat');
      if (profile === 'mixed') rotate('v3');
      await wallet.loadMint(true);
      const active = wallet.getKeyset();
      expect(active.id).toStartWith('02');
      await repo.keysetRepository.addKeyset(
        fromMintKeyset(mintUrl, active.toMintKeyset(), active.keys),
      );

      // Drop the accepted on-chain response. CDK performs its own signature checks on replay.
      const send = globalThis.fetch;
      const responses: number[] = [];
      const checks: Array<{ path: string; ids?: string[] }> = [];
      using transport = spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.startsWith('/v1/mint/quote/'))
          checks.push({ path, ids: init?.body ? JSON.parse(String(init.body)).quotes : undefined });
        const response = await send(input, init);
        if (String(input) === `${mintUrl}/v1/mint/onchain/batch`) {
          if (response.ok) {
            responses.push(response.status);
            await response.arrayBuffer();
            throw new TypeError('lost batch response');
          }
          const error = (await response.clone().json()) as { code: number };
          responses.push(error.code);
        }
        return response;
      }) as typeof fetch);
      for (const method of ['bolt11', 'bolt12', 'onchain'] as const) {
        const fund = async () => {
          const quote = await quotes.create(
            method === 'onchain' ? { mintUrl, method } : { mintUrl, method, amount: 8 },
          );
          expect(quote.pubkey).toBeTruthy();
          let funded = await quotes.refresh(quote);
          for (let i = 0; i < 75 && funded.amountPaid.lessThan(8); i++) {
            await Bun.sleep(200);
            funded = await quotes.refresh(quote);
          }
          expect(funded.amountPaid.greaterThanOrEqual(8)).toBe(true);
          return quote;
        };
        const quote = await fund();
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
        const first = method === 'bolt11' ? await fund() : quote;
        const second = await fund();
        checks.length = 0;
        const batch = await mint.batch.execute({
          mintUrl,
          method,
          members: [
            { quoteId: first.quoteId, amount: method === 'bolt11' ? 8 : 1 },
            { quoteId: second.quoteId, amount: 8 },
          ],
        });
        // Settlement invalidated only the first reusable quote. Check the pair together.
        expect(checks).toEqual(
          method === 'bolt11'
            ? []
            : [{ path: `/v1/mint/quote/${method}/check`, ids: [first.quoteId, second.quoteId] }],
        );
        expect(batch.members.map((m) => m.startingAmountIssued?.toNumber())).toEqual([
          method === 'bolt11' ? 0 : 7,
          0,
        ]);
        expect(batch.outputData.keep.every((o) => o.blindedMessage.id === active.id)).toBe(true);
        if (method === 'onchain') {
          expect(batch.state).toBe('executing');
          checks.length = 0;
          await mint.batch.recovery.run();
          expect(checks).toEqual([]);
          expect(responses).toEqual([200, 20008]);
          expect((await mint.batch.get(batch.id))?.state).toBe('executing');
          for (const member of [first, second]) {
            expect((await quotes.refresh(member)).amountIssued.toNumber()).toBe(8);
            await expect(mint.prepare({ quote: member, amount: 1 })).rejects.toMatchObject({
              reason: 'quote_busy',
            });
          }
        } else {
          expect(batch.state, batch.error).toBe('finalized');
        }
      }
      // 24 BOLT11 + 16 BOLT12 + 7 on-chain, with the final 9 still unresolved.
      expect(sumProofs(await repo.proofRepository.getAvailableProofs(mintUrl)).toNumber()).toBe(47);
    } finally {
      await services.mintSwap.dispose();
      if (profile === 'mixed') rotate('v2');
    }
  }, 60_000);
}
