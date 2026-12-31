# Minting Cashu Token

The process of swapping value for a Cashu token is called "minting". To mint
with Coco you first create a canonical mint quote, then prepare a mint operation
from that quote. The mint operation amount uses the canonical quote's stored
unit.

Before minting, ensure the mint is added and trusted (see [Adding a Mint](./adding-mints.md)):

```ts
// Add and trust the mint first
await coco.mint.addMint('https://minturl.com', { trusted: true });

// Create a quote first
const quote = await coco.quotes.mint.create({
  mintUrl: 'https://minturl.com',
  amount: 21,
  method: 'bolt11',
});

// Prepare an operation from the quote
const pendingMint = await coco.ops.mint.prepare({
  quote,
  amount: 21,
});
```

When the mint advertises NUT-20, Coco locks each new BOLT11 quote to a fresh
Wallet key and stores the key before requesting the invoice. Coco uses that key
automatically when redeeming the quote. Other mints receive an unlocked request.
Pass `locked: true` to require locking or `locked: false` to opt out when creating
the quote.

You can also specify a custom unit.

```ts
const customUnitQuote = await coco.quotes.mint.create({
  mintUrl: 'https://minturl.com',
  amount: { amount: 10, unit: 'usd' },
  method: 'bolt11',
});

const customUnitMint = await coco.ops.mint.prepare({
  quote: customUnitQuote,
  amount: 10,
});
```

The canonical quote and returned pending mint operation both expose `request`,
the BOLT11 payment request that needs to be paid before minting can happen. When
[Watchers and Processors](../pages/watchers-processors.md) are activated (they
are by default) Coco will automatically check whether the quote has been paid
and redeem it automatically.
Use operation events to react to completion.

```ts
const quote = await coco.quotes.mint.create({
  mintUrl: 'https://minturl.com',
  amount: 21,
  method: 'bolt11',
});

const pendingMint = await coco.ops.mint.prepare({
  quote,
  amount: 21,
});

console.log('pay this: ', pendingMint.request);
console.log('this is the quote id: ', pendingMint.quoteId);

const completed = new Promise<void>((resolve, reject) => {
  let offFinalized = () => {};
  let offFailed = () => {};
  const cleanup = () => {
    offFinalized();
    offFailed();
  };

  offFinalized = coco.on('mint-op:finalized', (payload) => {
    if (payload.operationId !== pendingMint.id) return;
    cleanup();
    resolve();
  });
  offFailed = coco.on('mint-op:failed', ({ operationId, operation }) => {
    if (operationId !== pendingMint.id) return;
    cleanup();
    reject(new Error(operation.terminalFailure?.reason ?? operation.error ?? 'Mint failed'));
  });
});

await completed;
```

If you disable the default mint processor and want to finalize manually, listen
for the quote update and then call the idempotent operation finalizer.

```ts
const ready = new Promise<void>((resolve) => {
  const off = coco.on('mint-quote:updated', (payload) => {
    if (payload.mintUrl !== pendingMint.mintUrl || payload.quoteId !== pendingMint.quoteId) {
      return;
    }
    if (
      'state' in payload.quote &&
      (payload.quote.state === 'PAID' || payload.quote.state === 'ISSUED')
    ) {
      off();
      resolve();
    }
  });
});

await ready;
await coco.ops.mint.finalize(pendingMint.id);
```

Reusable onchain and BOLT12 mint quotes are created through the same quote API.
The quote request is the address, offer, or payment request to fund. Refresh the
quote to observe payments. Coco claims available value automatically by default.
To choose withdrawal amounts as shown below, set
`processors.mintOperationProcessor.autoClaimMintQuotes: false` for the session.
Wait for funding before preparing a reusable draw and finish it before preparing
the next one. Apps can listen for `mint-quote:updated` by `{ mintUrl, quoteId }`.

```ts
import { Amount } from '@cashu/cashu-ts';

const quote = await coco.quotes.mint.create({
  mintUrl: 'https://minturl.com',
  method: 'onchain',
  unit: 'sat',
});

console.log('fund this: ', quote.request);

const refreshed = await coco.quotes.mint.refresh({
  mintUrl: 'https://minturl.com',
  quoteId: quote.quoteId,
});

const reported = refreshed.amountPaid.subtract(refreshed.amountIssued);

if (reported.greaterThanOrEqual(Amount.from(5))) {
  const pendingOnchainMint = await coco.ops.mint.prepare({
    quote,
    amount: 5,
  });

  await coco.ops.mint.finalize(pendingOnchainMint.id);
}
```

BOLT12 uses the same quote-first shape. A fixed amount on a BOLT12 quote is
encoded into the reusable offer and constrains each payer payment, but the
wallet still chooses how much to mint from the claimable quote balance.

```ts
const offerQuote = await coco.quotes.mint.create({
  mintUrl: 'https://minturl.com',
  method: 'bolt12',
  unit: 'sat',
  amount: { amount: 21, unit: 'sat' },
  description: 'Mint 21 sats',
});

console.log('pay this offer:', offerQuote.request);

const refreshedOffer = await coco.quotes.mint.refresh({
  mintUrl: 'https://minturl.com',
  quoteId: offerQuote.quoteId,
});

const reported = refreshedOffer.amountPaid.subtract(refreshedOffer.amountIssued);
if (reported.greaterThanOrEqual(Amount.from(10))) {
  const pendingOfferMint = await coco.ops.mint.prepare({ quote: refreshedOffer, amount: 10 });
  await coco.ops.mint.execute(pendingOfferMint.id);
}
```

Coco rechecks the available balance and reservation at preparation. If you get
`MintAdmissionError` with reason `quote_busy`, resume the existing claim. With
`insufficient_balance`, refresh after more funding or choose a smaller amount.

`quoteId` identifies the remote quote. Store
`pendingMint.id`, `pendingOnchainMint.id`, or `pendingOfferMint.id` when you
need to resume a specific operation later.

For the full state machine and action reference, see
[Mint Operations](../pages/mint-operations.md). For multi-unit behavior, see
[Multi-Unit Support](../pages/multi-unit-support.md).
