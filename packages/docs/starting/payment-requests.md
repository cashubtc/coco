# Payment Requests

Payment requests (NUT-18) provide a standardized way to request payments in Cashu. A payment request encodes information about the requested payment, including the amount, allowed mints, and how the tokens should be delivered.

## Reading a Payment Request

To handle a payment request, first parse it using `paymentRequests.parse()`:

```ts
const paymentRequest = 'creqA...'; // encoded payment request

const prepared = await coco.paymentRequests.parse(paymentRequest);

console.log('Transport:', prepared.transport.type);
console.log('Amount:', prepared.amount);
console.log('Unit:', prepared.unit);
console.log('Allowed mints:', prepared.allowedMints);
console.log('Matching mints:', prepared.payableMints);
```

The returned `ResolvedPaymentRequest` contains:

- **transport** - How to deliver the tokens (`inband`, `http`, or `nostr`)
- **amount** - The receiver's requested net amount after redemption input fees (optional, but required for payment)
- **unit** - The requested unit, normalized to lowercase
- **allowedMints** - List of allowed mints from the request
- **payableMints** - Trusted mints with enough balance for the nominal requested amount. For P2PK
  requests, this also requires NUT-11 support. Preparation checks affordability including all fees.
  A request without an amount is checked against zero unless you pass the amount you intend to pay,
  as in `paymentRequests.parse(paymentRequest, { amount: 50 })`. The request stays amountless, so
  pass the amount to `paymentRequests.prepare()` as well. An intended amount in a different unit
  than the request's throws `UnitMismatchError`, and one that differs from a fixed request's amount
  throws `PaymentRequestError`.
- **spendingCondition** - Optional NUT-10 requirement details. Valid P2PK
  requirements are exposed as normalized P2PK options; unsupported or malformed
  requirements are exposed as diagnostics.

## Amounts and Input Fees

Supply the amount the receiver should be able to spend. Coco automatically covers the input fee
for redeeming the outgoing proofs, using their keysets and aggregate fee rounding. This applies
to fixed requests and to `options.amount` for amountless requests, for both in-band and HTTP
delivery. Do not add a receiver fee yourself.

The prepared result keeps the amounts distinct:

- `transaction.request.amount` and `unit` retain the requested net target.
- `transaction.sendOperation.amount` is the gross outgoing proof value, including the receiver's
  fee allowance. It can exceed the net target.
- `transaction.sendOperation.fee` is still the payer-side preparation fee, such as a swap input
  fee. It does **not** include the receiver's fee allowance.

For example, a 7-sat request at a mint charging 100 input-fee ppk can produce one 8-sat proof.
The receiver pays 1 sat to redeem it and receives 7 spendable sats. If preparation consumes one
input in a swap, the payer also funds that swap's separate 1-sat fee. Existing proofs that cover
the net target and their own redemption fee can be sent directly without that swap cost.

At zero-fee mints, no fee allowance is added. For P2PK requests, the entire outgoing value,
including the fee allowance, is locked to the requested condition. Preparation rejects insufficient
funding before delivery and rolls back proof reservations and Output Allocation. Execution and
recovery reuse the committed output plan. Already prepared operations keep their original meaning.
Ordinary `ops.send.prepare()` amounts continue to mean face value unless the caller explicitly
sets `coverReceiverFees: true`. Payment Requests enable that same Send preparation option automatically.

## P2PK Payment Request Requirements

Payment requests can include a NUT-10 spending condition. Coco currently supports
payer-side NUT-11 P2PK requirements. When `paymentRequests.parse()` sees a valid
P2PK requirement, the resolved request includes normalized P2PK options:

```ts
const prepared = await coco.paymentRequests.parse(paymentRequest);

if (prepared.spendingCondition?.kind === 'P2PK') {
  console.log('P2PK options:', prepared.spendingCondition.p2pk.options);
}
```

For P2PK payment requests, `payableMints` only includes mints that are:

- trusted by this Coco instance
- holding enough spendable balance for the requested unit and amount
- allowed by the payment request's mint list, if present
- advertising NUT-11 support in mint info

If a request contains unsupported NUT-10, HTLC, or malformed P2PK requirements,
`parse()` returns `payableMints: []` and preserves the reason in
`spendingCondition`. `prepare()` also enforces the requirement before creating a
send operation, so funds are not moved for unsupported or malformed requirements.

## Transport Types

Payment requests specify how tokens should be delivered:

### Inband Transport

With inband transport, your application handles the token delivery. This is useful for QR codes, NFC, messaging apps, or any custom delivery mechanism.

```ts
const prepared = await coco.paymentRequests.parse(paymentRequest);

if (prepared.transport.type === 'inband') {
  const transaction = await coco.paymentRequests.prepare(prepared, {
    mintUrl: 'https://mint.url',
  });
  const result = await coco.paymentRequests.execute(transaction);

  if (result.type === 'inband') {
    // Your delivery logic here
    // e.g., display as QR code, send via NFC, post to chat
    console.log('Token to deliver:', result.token);
  }
}
```

### HTTP Transport

With HTTP transport, tokens are automatically POSTed to a URL specified in the payment request.

```ts
const prepared = await coco.paymentRequests.parse(paymentRequest);

if (prepared.transport.type === 'http') {
  const transaction = await coco.paymentRequests.prepare(prepared, {
    mintUrl: 'https://mint.url',
  });
  const result = await coco.paymentRequests.execute(transaction);

  if (result.type === 'http' && result.response.ok) {
    console.log('Payment delivered successfully');
  } else {
    console.error('Payment delivery failed');
  }
}
```

### Nostr Transport

Core can parse Nostr payment-request transports, but relay delivery is owned by an
optional transport plugin. Calling `paymentRequests.execute()` for a Nostr request
throws unless the app routes the prepared send through a plugin.

```ts
const prepared = await coco.paymentRequests.parse(paymentRequest);

if (prepared.transport.type === 'nostr') {
  // Hand this request to the Nostr payment-request plugin.
  console.log(prepared.transport.target);
}
```

## Creating a Payment Request to Receive

Incoming payment requests live under `paymentRequests.incoming`. Created requests are
active immediately. Use `cancel()` to stop accepting future payloads; completed and
cancelled requests remain queryable.

```ts
const request = await coco.paymentRequests.incoming.create({
  amount: 100,
  unit: 'sat',
  mints: ['https://mint.url'],
  description: 'Coffee',
  singleUse: true,
});

console.log(request.encodedRequest);
```

Bare incoming request amounts default to sats. For custom units, pass the
amount and unit together or provide an explicit `unit`:

```ts
const usdRequest = await coco.paymentRequests.incoming.create({
  amount: { amount: 5, unit: 'usd' },
  mints: ['https://mint.url'],
});
```

For in-band delivery, receive a `PaymentRequestPayload` from your own transport and
claim it against the request:

```ts
const result = await coco.paymentRequests.incoming.claimPayload(request.id, payload, {
  transport: 'inband',
  transportMessageId: messageId,
});

console.log(result.operation.state);
```

Coco checks the net amount before the first swap. For a 100-sat request with a
1-sat mint input fee, a delivery of 100 sats returns a `rejected` attempt and
leaves the request open. A delivery of 101 sats covers the request.

Coco saves the prepared Receive Operation, its output allocation and the attempt’s
child ID, fee and net amount in one wallet transaction. These amounts can be present
while the attempt is still `receiving`. Check for `finalized` before treating the
payment as settled.

If linking fails or the output keyset changes during preparation, the transport can
redeliver the payload. On restart, Coco checks a saved payload against its hash
before preparing it. A temporary failure leaves it available for another recovery
pass. For older wallets, Coco can find an unlinked child by its attempt ID. If the
child and payload are both missing, the wallet can accept redelivery.

When a claim encounters an error, Coco checks the saved attempt and child. If the
child has finalized, Coco can repair the local records and return the settled payment
without another swap. If `claimPayload()` throws after the child is saved, the
payment can still finish. On startup, Coco resumes a `prepared` child using its
saved inputs and outputs.
For an `executing` child, recovery first checks the wallet for output proofs saved by that
child. If the wallet has the complete set, recovery can finalize the child offline.
Otherwise it checks the inputs at the mint. It replays the saved swap if all inputs are
unspent, or asks the mint to restore the saved outputs if all inputs are spent. If the
mint is unreachable and the local proofs are incomplete, the attempt stays in `receiving`.
To retry recovery while the wallet is open, call
`coco.paymentRequests.incoming.recovery.run()`.

For Nostr delivery, install a Nostr payment-request plugin. The plugin registers the
transport handler that creates the Nostr descriptor, subscribes to relays, decrypts
incoming events, and calls `ingestPayload()`:

```ts
await coco.paymentRequests.incoming.create({
  amount: 100,
  mints: ['https://mint.url'],
  transport: 'nostr',
});
```

Coco assigns a request ID at creation. The payload must include that ID even
when you call `claimPayload()` with the local operation ID.

Coco snapshots the payload when ingestion starts and records the delivery before
starting the Receive Operation. Recovery uses this snapshot even if the caller
later changes a proof witness. Replaying a settled payment returns the original
attempt, including when a new request has reused the same public ID.

For a single-use request, a competing delivery reports `OperationInProgressError`
while the first claim is in flight. If the first claim fails and the request is
still active, the transport can redeliver the competing payment with the same
payload and message ID. A duplicate of an in-flight payment also reports busy.

If a payment arrives during `activate()`, call `ingestPayload()` on the same Coco
instance that called `create()`. If activation then throws, Coco waits for that
instance's acceptance step before checking whether to cancel the request. `create()`
reports the transport error, and an accepted payment can still settle.
If another session handles the delivery, cancellation can happen before that session
records the attempt.

Incoming payment request creation with `nut10` is not supported yet. Receiver-side
validation of incoming payloads against a request's `nut10` requirement is also
out of scope for core today.

## Specifying the Amount

If the payment request doesn't include an amount, you must provide one:

```ts
// Amount from request
const transaction = await coco.paymentRequests.prepare(prepared, { mintUrl });
const result = await coco.paymentRequests.execute(transaction);

// Override or provide amount
const customTx = await coco.paymentRequests.prepare(prepared, { mintUrl, amount: 100 });
const customResult = await coco.paymentRequests.execute(customTx);
```

For custom-unit requests without an embedded amount, provide the amount and unit
together:

```ts
const customUnitTx = await coco.paymentRequests.prepare(prepared, {
  mintUrl,
  amount: { amount: 5, unit: prepared.unit },
});
```

> **Note:** If the payment request specifies an amount or unit, providing a different amount or unit will throw an error. The requested amount is always exact.

## Choosing a Mint

Payment requests may restrict which mints are acceptable. Verify your chosen mint is allowed:

```ts
const prepared = await coco.paymentRequests.parse(paymentRequest);

// Pick any mint that matches the request
const mintUrl = prepared.payableMints[0];

if (!mintUrl) {
  throw new Error('No suitable mint found');
}

const transaction = await coco.paymentRequests.prepare(prepared, { mintUrl });

// Use this mint for the payment
await coco.paymentRequests.execute(transaction);
```

For P2PK requests, do not choose from `allowedMints` directly. Use
`payableMints`, because it also applies the NUT-11 mint capability check.

## Error Handling

Payment request operations can throw errors in several cases:

```ts
try {
  const prepared = await coco.paymentRequests.parse(paymentRequest);
  const transaction = await coco.paymentRequests.prepare(prepared, { mintUrl });
  await coco.paymentRequests.execute(transaction);
} catch (error) {
  // Possible errors:
  // - Malformed payment request
  // - Unsupported transport type
  // - Mint not in allowed list
  // - Amount mismatch
  // - Unit mismatch
  // - Insufficient balance
  // - Unsupported or malformed NUT-10 requirement
  // - Selected mint does not advertise NUT-11 for a P2PK request
  console.error('Payment failed:', error.message);
}
```

## Complete Example

```ts
async function payRequest(paymentRequest: string) {
  // 1. Parse the payment request
  const prepared = await coco.paymentRequests.parse(paymentRequest);

  // 2. Pick a suitable mint
  const mintUrl = prepared.payableMints[0];

  if (!mintUrl) {
    throw new Error('No suitable mint with sufficient balance');
  }

  // 3. Prepare the transaction
  const transaction = await coco.paymentRequests.prepare(prepared, { mintUrl });

  // 4. Execute based on transport type
  const result = await coco.paymentRequests.execute(transaction);

  if (result.type === 'http') {
    return { success: result.response.ok, response: result.response };
  }

  if (result.type === 'inband') {
    // Add your delivery logic here
    return { success: true, token: result.token };
  }
}
```
