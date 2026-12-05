import { Amount, JSONInt, PaymentRequest, PaymentRequestTransportType } from '@cashu/cashu-ts';
import type { PaymentRequestPayload } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it } from 'bun:test';
import { initializeCoco, MemoryRepositories, type Manager } from '../../index.ts';
import type { ServiceMap } from '../../plugins/types.ts';

const mintUrl = process.env.MINT_URL ?? 'http://localhost:3338';
const unit = process.env.CUSTOM_UNIT ?? 'sat';
const sessions: Manager[] = [];

type TransportHandler = Parameters<
  ServiceMap['paymentRequestReceiveService']['registerTransportHandler']
>[0];

async function session(handler?: TransportHandler) {
  const repo = new MemoryRepositories();
  const seed = crypto.getRandomValues(new Uint8Array(64));
  const coco = await initializeCoco({
    repo,
    seedGetter: async () => seed,
    plugins: handler
      ? [
          {
            name: 'incoming-post-transport',
            required: ['paymentRequestReceiveService'],
            onInit: ({ services }) =>
              services.paymentRequestReceiveService.registerTransportHandler(handler),
          },
        ]
      : [],
    watchers: {
      mintOperationWatcher: { disabled: true },
      proofStateWatcher: { disabled: true },
      meltQuoteWatcher: { disabled: true },
    },
    processors: {
      mintOperationProcessor: { disabled: true },
      meltSettlementProcessor: { disabled: true },
      mintSwapOperationProcessor: { disabled: true },
    },
    requestRateLimit: { disabled: true },
  });
  sessions.push(coco);
  return { coco, repo };
}

/** Trusts the real mint and mints `amount` through a paid bolt11 Quote. */
async function fund(coco: Manager, amount: number): Promise<void> {
  await coco.mint.addMint(mintUrl, { trusted: true });
  const quote = await coco.quotes.mint.create({
    mintUrl,
    method: 'bolt11',
    amount: { amount, unit },
  });
  const mint = await coco.ops.mint.prepare({
    quote: { mintUrl, method: 'bolt11', quoteId: quote.quoteId },
    amount,
  });
  let minted = await coco.ops.mint.execute(mint.id);
  for (let attempt = 0; minted.state !== 'finalized' && attempt < 30; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    minted = await coco.ops.mint.refresh(mint.id);
    if (minted.state === 'pending') minted = await coco.ops.mint.execute(mint.id);
  }
  expect(minted.state).toBe('finalized');
}

afterEach(async () => {
  for (const coco of sessions.splice(0)) await coco.dispose();
});

// Core-only public HTTP delivery contract coverage: no adapter schema or repository contract
// changes. Exercises real Manager payer and receiver sessions against the real mint with only
// the receiver HTTP callback boundary intercepted in-process.
describe('Payment Request HTTP delivery', () => {
  it('delivers a NUT-18 PaymentRequestPayload that Coco incoming.ingestPayload accepts', async () => {
    const target = 'https://receiver.test/pay';
    const requestId = 'http-delivery-interop';
    const { coco: payer } = await session();
    const { coco: receiver } = await session({
      type: 'post',
      activate: () => undefined,
      deactivate: () => undefined,
    });
    await fund(payer, 64);
    await receiver.mint.addMint(mintUrl, { trusted: true });

    const incoming = await receiver.paymentRequests.incoming.create({
      amount: { amount: 32, unit },
      mints: [mintUrl],
      requestId,
      singleUse: true,
      transport: {
        type: PaymentRequestTransportType.POST,
        target,
      },
    });

    const parsed = await payer.paymentRequests.parse(incoming.encodedRequest);
    expect(parsed.transport).toEqual({ type: 'http', url: target });
    const prepared = await payer.paymentRequests.prepare(parsed, { mintUrl });

    const originalFetch = globalThis.fetch;
    let postedBody: string | undefined;
    globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
      if (args[0] === target) {
        postedBody = String(args[1]?.body ?? '');
        return new Response(null, { status: 204 });
      }
      return originalFetch(...args);
    }, originalFetch);

    try {
      const paid = await payer.paymentRequests.execute(prepared);
      expect(paid.type).toBe('http');
      if (paid.type === 'http') {
        expect(paid.response.status).toBe(204);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(postedBody).toBeDefined();
    const parsedPayload = JSONInt.parse(postedBody!) as PaymentRequestPayload;
    expect(parsedPayload.id).toBe(requestId);
    expect(parsedPayload.mint).toBe(mintUrl);
    expect(parsedPayload.unit).toBe(unit);
    expect(parsedPayload.proofs.length).toBeGreaterThan(0);
    expect(typeof parsedPayload.proofs[0]?.amount).toBe('number');

    const claim = await receiver.paymentRequests.incoming.ingestPayload(postedBody!, {
      transport: 'post',
    });
    expect(claim.attempt.state).toBe('finalized');
    expect(claim.operation.id).toBe(incoming.id);
    expect(claim.operation.state).toBe('completed');
    expect((await receiver.wallet.balances.byUnit())[unit]?.spendable).toEqual(Amount.from(32));
  }, 30000);

  it('preserves request id in HTTP POST payload for an amountless request', async () => {
    const target = 'https://receiver.test/pay-amountless';
    const requestId = 'amountless-http-interop';
    const { coco: payer } = await session();
    const { coco: receiver } = await session();
    await fund(payer, 64);
    await receiver.mint.addMint(mintUrl, { trusted: true });

    const encoded = new PaymentRequest(
      [{ type: PaymentRequestTransportType.POST, target }],
      requestId,
      undefined,
      unit,
      [mintUrl],
    ).toEncodedRequest();

    const parsed = await payer.paymentRequests.parse(encoded, { amount: 32 });
    const prepared = await payer.paymentRequests.prepare(parsed, {
      mintUrl,
      amount: { amount: 32, unit },
    });

    const originalFetch = globalThis.fetch;
    let postedBody: string | undefined;
    globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
      if (args[0] === target) {
        postedBody = String(args[1]?.body ?? '');
        return new Response(null, { status: 204 });
      }
      return originalFetch(...args);
    }, originalFetch);

    try {
      const paid = await payer.paymentRequests.execute(prepared);
      expect(paid.type).toBe('http');
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(postedBody).toBeDefined();
    const parsedPayload = JSONInt.parse(postedBody!) as PaymentRequestPayload;
    expect(parsedPayload.id).toBe(requestId);
    expect(parsedPayload.mint).toBe(mintUrl);
    expect(parsedPayload.unit).toBe(unit);
    expect(parsedPayload.proofs.length).toBeGreaterThan(0);

    const received = await receiver.ops.receive.prepare({ token: parsedPayload });
    await receiver.ops.receive.execute(received.id);
    expect((await receiver.wallet.balances.byUnit())[unit]?.spendable).toEqual(Amount.from(32));
  }, 30000);
});
