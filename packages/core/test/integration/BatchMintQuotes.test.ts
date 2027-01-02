import { expect, it, spyOn } from 'bun:test';
import { initializeCoco } from '../../Manager.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';

// Core owns the processor's HTTP selection. The fixture supplies real reusable quotes and issuance.
it('checks both CDK BOLT12 quotes once before automatic Batch Mint on restart', async () => {
  const mintUrl = process.env.MINT_URL!;
  const unit = process.env.CUSTOM_UNIT ?? 'sat';
  const repo = new MemoryRepositories();
  const seed = crypto.getRandomValues(new Uint8Array(64));
  const start = (automatic: boolean) =>
    initializeCoco({
      repo,
      seedGetter: async () => seed,
      requestRateLimit: { disabled: true },
      watchers: {
        mintOperationWatcher: { disabled: true },
        proofStateWatcher: { disabled: true },
        meltQuoteWatcher: { disabled: true },
      },
      processors: {
        mintOperationProcessor: { disabled: !automatic, processIntervalMs: 10 },
        meltSettlementProcessor: { disabled: true },
        mintSwapOperationProcessor: { disabled: true },
      },
    });
  let coco = await start(false);
  try {
    await coco.mint.addMint(mintUrl, { trusted: true });
    const ids: string[] = [];
    for (const amount of [8, 4]) {
      const quote = await coco.quotes.mint.create({
        mintUrl,
        method: 'bolt12',
        amount: { amount, unit },
      });
      ids.push(quote.quoteId);
      let funded = await coco.quotes.mint.refresh(quote);
      for (let i = 0; i < 50 && funded.amountPaid.lessThan(amount); i++) {
        await Bun.sleep(200);
        funded = await coco.quotes.mint.refresh(quote);
      }
      expect(funded.amountPaid.toNumber()).toBe(amount);
    }
    await coco.dispose();
    const send = globalThis.fetch;
    const checks: Array<{ path: string; ids?: string[] }> = [];
    const submissions: Array<{ ids: string[]; result: number }> = [];
    using transport = spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
      const path = new URL(String(input)).pathname;
      const response = await send(input, init);
      if (path.startsWith('/v1/mint/quote/'))
        checks.push({ path, ids: init?.body ? JSON.parse(String(init.body)).quotes : undefined });
      if (path === '/v1/mint/bolt12/batch') {
        const result = response.ok
          ? response.status
          : ((await response.clone().json()) as { code: number }).code;
        submissions.push({ ids: JSON.parse(String(init?.body)).quotes, result });
      }
      return response;
    }) as typeof fetch);
    coco = await start(true);
    await coco.waitForMintOperationProcessor();
    expect(checks).toEqual([{ path: '/v1/mint/quote/bolt12/check', ids }]);
    // Older CDK rejects amended NUT-20 signatures. cashu-ts retries the same batch once.
    expect(submissions).toEqual([
      ...(submissions.length === 2 ? [{ ids, result: 20008 }] : []),
      { ids, result: 200 },
    ]);
    const batches = await coco.ops.mint.batch.listByQuote({ mintUrl, quoteId: ids[0]! });
    expect(batches).toHaveLength(1);
    const [batch] = batches;
    expect(batch?.state).toBe('finalized');
    expect(batch?.members.map((m) => m.amount.toNumber())).toEqual([8, 4]);
  } finally {
    await coco.dispose();
  }
}, 30_000);
