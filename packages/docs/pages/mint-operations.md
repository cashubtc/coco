# Mint Operations

A Mint Quote tracks payment. A Mint Operation records a claim against that
quote. Creating a quote saves the payment request. A fresh standalone claim
enters history when Coco commits its exact outputs and reserves the amount.

## Claim paid value

Automatic claiming is enabled by default. To control when and how much you claim,
set `processors.mintOperationProcessor.autoClaimMintQuotes` to `false` when
initializing Coco. Otherwise the processor can claim the remaining balance.

For a paid BOLT11 invoice, refresh the stored quote if the watcher has not
observed payment yet. Then claim its full amount.

```ts
const quote = await coco.quotes.mint.refresh({ mintUrl, quoteId });
const claim = await coco.ops.mint.execute({ quote });
await saveClaimId(claim.id);

if (claim.state === 'executing') {
  // Recover this exact request, including after a restart.
  const latest = await coco.ops.mint.refresh(claim.id);
  console.log(latest.state);
}
```

`quote` can also be a `MintQuoteRef` containing `{ mintUrl, method, quoteId }`.
Pass an optional `AmountLike` in the quote's unit. BOLT11 requires the full,
unreserved invoice amount. Coco refreshes BOLT12 and on-chain quotes before
admission. For these reusable quotes, pass a positive partial amount or omit
`amount` to claim all available value. Expiry alone does not prevent redemption.

Admission rejects an unpaid or unavailable claim without allocating outputs,
advancing counters or creating a history entry. A quote observation already
committed remains visible. A background refresh can keep the previous balance
when the mint reports stale or conflicting amounts. A fresh reusable claim
stops if the fetched paid or issued amount disagrees with that balance.

After admission the result includes the operation ID and its stored state.
`finalized` means the Wallet has verified and recorded every output. A definitive
rejection can return `failed`. If wallet setup fails before submission or the
mint's response is ambiguous, the request stays `executing` with its reservation
intact. If storage fails after admission,
`MintOperationPersistenceError.operationId` identifies the saved request.

::: warning Each call requests a new claim
Do not automatically retry `execute({ quote, amount })` after losing a result.
Coco generates the ID. Use `refresh(id)` or `finalize(id)` to recover that claim.
If you lost the ID, inspect `coco.ops.mint.listByQuote({ mintUrl, quoteId })`
before deciding whether to claim again. Multiple claims can share a quote and amount.

For example, if a 10 sat claim against a 30 sat offer finalized before the result
was lost, recovering it by ID leaves 20 sats available. Calling
`execute({ quote, amount: 10 })` again can claim another 10 sats under a new ID.
:::

## API Surface (`coco.ops.mint`)

The operation lifecycle API is exposed through `coco.ops.mint`:

- `execute({ quote, amount? })` admits and submits a new standalone claim
- `prepare({ quote, amount })` prepares a pending mint operation from an
  existing canonical quote or quote ref. Reusable onchain quotes require
  `amount` because one quote can fund multiple operations.
- `execute(operationOrId)` resumes an existing operation
- `checkPayment(operationId)` checks the remote quote state for a pending
  operation
- `refresh(operationId)` checks or recovers an operation and returns the latest
  stored state
- `finalize(operationId)` executes or recovers the operation until it reaches a
  terminal state when possible
- `get(operationId)`, `listByQuote({ mintUrl, quoteId })`, `listPending()`, and
  `listInFlight()` load persisted operation state. Use `operationId` for local
  operation identity; a `quoteId` is remote quote identity and can be shared by
  more than one local operation.

Built-in mint methods are `bolt11`, `onchain`, and `bolt12`. Public quote
lookups use `{ mintUrl, quoteId }`; operation preparation accepts the full
canonical quote or a structural quote ref with `{ mintUrl, quoteId, method }`.
The old single-operation quote lookup was removed because reusable quotes can
back multiple mint operations; use `listByQuote({ mintUrl, quoteId })` instead.

## BOLT11 quote locking

The optional `locked` field on `coco.quotes.mint.create` controls new BOLT11 quotes.

| `locked` | Mint advertises NUT-20 | Mint does not advertise NUT-20           |
| -------- | ---------------------- | ---------------------------------------- |
| Omitted  | Locked quote           | Unlocked quote                           |
| `true`   | Locked quote           | Creation fails before a key is allocated |
| `false`  | Unlocked quote         | Unlocked quote                           |

For each locked request, Coco derives a fresh key from the Wallet Seed and
persists it before contacting the quote endpoint. The mint must echo that exact
public key. Coco rejects an unexpected lock on an unlocked request and never
retries a failed locked request as unlocked.

Existing unlocked quotes remain readable, refreshable and redeemable without a
key. BOLT12, onchain and Mint Swap destination quotes always use a lock.

## Quote Identity and Refs

`QuoteIdentity` is the methodless lookup shape `{ mintUrl, quoteId }`. Use it
for canonical quote get/refresh calls and for quote-based operation queries:

```ts
const quoteIdentity = { mintUrl, quoteId: quote.quoteId };

const currentQuote = await coco.quotes.mint.get(quoteIdentity);
const refreshedQuote = await coco.quotes.mint.refresh(quoteIdentity);
const operations = await coco.ops.mint.listByQuote(quoteIdentity);
```

Operation preparation accepts a `MintQuoteRef`, which is structurally
`{ mintUrl, quoteId, method }`. Full canonical mint quote objects already
satisfy that ref type, so pass the quote object directly:

```ts
const quote = await coco.quotes.mint.create({
  mintUrl,
  amount: 100,
  method: 'bolt11',
});

const pending = await coco.ops.mint.prepare({
  quote,
  amount: 100,
});
```

`prepare({ quote, amount })` derives the quote unit, method data, and request
details from canonical quote storage. Do not pass public `unit`, `method`, or
`methodData` siblings to mint operation prepare.

## Quote Resurfacing (`coco.quotes.mint`)

Use `coco.quotes.mint` when an app needs to show a quote payment request again
after reload without creating or loading a mint operation:

- `create({ mintUrl, amount, unit?, method })` creates and persists a canonical
  quote row only
- `import({ mintUrl, method, quote })` imports an existing remote quote snapshot
  into canonical quote storage only
- `get({ mintUrl, quoteId })` loads a canonical quote by quote identity
- `listPending({ method? })` lists canonical quote rows that have not reached
  `ISSUED`
- `refresh({ mintUrl, quoteId })` checks the remote quote state and
  persists the canonical quote update before emitting `mint-quote:updated`

`mint-quote:updated` is emitted when a quote is created/imported or remote
settlement state changes. Stable metadata-only updates do not emit. Importing a
quote can therefore start watcher interest, but it does not create history or a
mint operation. Use `coco.ops.mint.execute({ quote })` to claim paid value manually.
Use `coco.on('mint-quote:updated', ...)` for live application quote state, and
use `mint-op:finalized`, `mint-op:failed`, or `coco.ops.mint.finalize(...)` for
issuance completion.

For BOLT11 quotes, the invoice is available at `quote.request`. For reusable
onchain quotes, the address/payment request is also available at `quote.request`.
The reusable balance available to a new claim is
`max(0, paid − max(issued, locally finalized) − reserved)`.
Count standalone operations and each matching batch member. An executing claim
reserves its amount until local finalization or proven non-issuance, even when
the mint already reports that amount as issued.

## Operation States

Fresh explicit and automatic standalone claims start at `executing` and emit
`mint-op:executing` after commit. Only prepared operations emit `mint-op:pending`.

| State       | Description                                                                    |
| ----------- | ------------------------------------------------------------------------------ |
| `init`      | Legacy intent without allocated outputs                                        |
| `pending`   | Quote and deterministic output data are persisted; payment may settle remotely |
| `executing` | Quote redemption or recovery is in progress                                    |
| `finalized` | Quote was issued and proofs were saved or recovered                            |
| `failed`    | Coco has positive evidence that this operation issued no proofs                |

## Lifecycle Actions

| Action                        | Valid input state                                       | Resulting state                                 | Use when                                                       |
| ----------------------------- | ------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------- |
| `execute({ quote, amount? })` | claimable quote                                         | `executing`, `finalized` or `failed`            | You want to make a new claim.                                  |
| `prepare(...)`                | canonical quote                                         | `pending`                                       | You are ready to track a quote as a mint operation.            |
| `checkPayment(operationId)`   | `pending`                                               | latest remote observation; may queue redemption | You want to update UI after the invoice may have been paid.    |
| `execute(operationOrId)`      | `pending`                                               | `finalized` or `failed`                         | You know the quote is payable and want to redeem it now.       |
| `refresh(operationId)`        | any, actively checks `pending` and recovers `executing` | latest stored state                             | You are showing stale persisted state or a recovery screen.    |
| `finalize(operationId)`       | `pending`, `executing`, or terminal                     | terminal state when possible                    | You want one explicit call to settle or recover the operation. |

With the default mint watcher and processor enabled, apps usually do not need to
poll `refresh()` in the happy path. BOLT11 mint quotes and reusable onchain mint
quotes are watched automatically by WebSocket when available and by polling as a
fallback. Show the payment request from the pending operation, then render the
latest operation state from events, hook state, or a targeted `checkPayment()`
action.

## Prepare -> Pay -> Finalize Flow

```ts
const quote = await coco.quotes.mint.create({
  mintUrl,
  amount: 100,
  method: 'bolt11',
});

const pending = await coco.ops.mint.prepare({
  quote,
  amount: 100,
});

showInvoice(pending.request);

const check = await coco.ops.mint.checkPayment(pending.id);

if (check.category === 'ready' || check.category === 'completed') {
  const terminal = await coco.ops.mint.finalize(pending.id);
  console.log('Mint operation state:', terminal.state);
}
```

## Reusable Quotes

Onchain and BOLT12 mint quotes are canonical quote records first. Create and
refresh them through `coco.quotes.mint`, then prepare one or more mint
operations against the same `{ mintUrl, quoteId }` identity.

```ts
const quote = await coco.quotes.mint.create({
  mintUrl,
  method: 'onchain',
  unit: 'sat',
});

showAddress(quote.request);

const refreshed = await coco.quotes.mint.refresh({
  mintUrl,
  quoteId: quote.quoteId,
});

const remotelyAvailable = refreshed.amountPaid.subtract(refreshed.amountIssued);
```

To mint part of the available balance explicitly, prepare an operation with the
amount to withdraw from the reusable quote.

```ts
const first = await coco.ops.mint.prepare({
  quote,
  amount: 25,
});

const second = await coco.ops.mint.prepare({
  quote,
  amount: 10,
});

await coco.ops.mint.finalize(first.id);
await coco.ops.mint.finalize(second.id);
```

BOLT12 uses the same quote-first flow. A fixed amount on a BOLT12 quote is
encoded into the reusable offer and constrains each payer payment, but it does
not constrain the later mint operation amount. Pass an explicit amount to claim
part of the balance.

```ts
const quote = await coco.quotes.mint.create({
  mintUrl,
  method: 'bolt12',
  unit: 'sat',
  amount: { amount: 100, unit: 'sat' },
  description: 'Coffee refill',
});

showOffer(quote.request);

const pending = await coco.ops.mint.prepare({
  quote,
  amount: 10,
});
```

When the mint watcher and processor are enabled, reusable quotes continue to be
watched after one claim finalizes so later deposits to the same reusable quote
can be detected. Funded reusable quotes are claimed automatically. If existing
pending operations do not consume all currently claimable balance, Coco creates
one additional mint operation for the remainder.

## Recovery

`initializeCoco()` runs mint recovery automatically. Pending operations are
rechecked for trusted mints, and executing operations are recovered by checking
whether deterministic outputs were saved or can be restored.

Use `refresh(operationId)` when a screen is opened with an old operation id:

```ts
const operation = await coco.ops.mint.refresh(operationId);

if (operation.state === 'finalized') {
  console.log('Mint complete');
}

if (operation.state === 'failed') {
  console.log('Mint failed:', operation.terminalFailure?.reason ?? operation.error);
}
```

## Events

::: warning Automatic claiming changes the completion event
Automatic claiming batches compatible quotes by default. A payment can be claimed successfully
without emitting `mint-op:finalized`, so a quote waiter listening only for that event can hang.
Follow [Awaiting automatically claimed payments](#awaiting-automatically-claimed-payments) below.
:::

The following events and operation-ID waiter apply to a standalone Mint Operation, such as one
returned by `coco.ops.mint.prepare()`. Prepared standalone operations are not converted into batches.

Settlement emits `proofs:saved` only for proofs it inserts. If Wallet Restore already saved some
outputs, those proofs keep their current state. The operation still emits `mint-op:finalized` once.

```ts
coco.on('mint-op:pending', ({ operationId, operation }) => {
  console.log('Mint pending', operationId, operation.request);
});

coco.on('mint-quote:updated', ({ quoteId, quote }) => {
  console.log('Quote updated', quoteId, quote.state);
});

coco.on('mint-op:executing', ({ operationId }) => {
  console.log('Mint executing', operationId);
});

coco.on('mint-op:finalized', ({ operationId, operation }) => {
  console.log('Mint finalized', operationId, operation.state);
});

coco.on('mint-op:failed', ({ operationId, operation }) => {
  console.log('Mint failed', operationId, operation.terminalFailure?.reason ?? operation.error);
});

const waitForMintCompletion = (operationId: string) =>
  new Promise<void>((resolve, reject) => {
    let offFinalized = () => {};
    let offFailed = () => {};
    const cleanup = () => {
      offFinalized();
      offFailed();
    };

    offFinalized = coco.on('mint-op:finalized', (payload) => {
      if (payload.operationId !== operationId) return;
      cleanup();
      resolve();
    });
    offFailed = coco.on('mint-op:failed', ({ operationId: failedId, operation }) => {
      if (failedId !== operationId) return;
      cleanup();
      reject(new Error(operation.terminalFailure?.reason ?? operation.error ?? 'Mint failed'));
    });
  });
```

### Awaiting automatically claimed payments

When the startup sweep or Mint Operation Processor claims a quote, it may use either a standalone
Mint Operation or a Batch Mint Operation. Listen to both `mint-op:finalized` and
`batch-mint-op:finalized`, matching the mint URL and quote ID. Batch events contain `operation.members`;
they do not contain a standalone operation for each quote, and their operation ID belongs to
`coco.ops.mint.batch`.

For a one-time BOLT11 payment, subscribe before exposing the payment request, then check persisted
state to cover completion before subscription (including during startup):

```ts
const quote = await coco.quotes.mint.get({ mintUrl, quoteId });
if (!quote || quote.method !== 'bolt11') throw new Error('Expected a BOLT11 quote');
const identity = { mintUrl: quote.mintUrl, quoteId: quote.quoteId };
let notified = false;
const reportClaimed = () => {
  if (notified) return;
  notified = true;
  cleanup();
  console.log('Payment claimed; proofs saved', identity);
};

const offMint = coco.on('mint-op:finalized', ({ mintUrl, operation }) => {
  if (mintUrl === identity.mintUrl && operation.quoteId === identity.quoteId) reportClaimed();
});
const offBatch = coco.on('batch-mint-op:finalized', ({ mintUrl, operation }) => {
  if (
    mintUrl === identity.mintUrl &&
    operation.members.some((member) => member.quoteId === identity.quoteId)
  )
    reportClaimed();
});
const cleanup = () => {
  offMint();
  offBatch();
};

try {
  const [standalone, batches] = await Promise.all([
    coco.ops.mint.listByQuote(identity),
    coco.ops.mint.batch.listByQuote(identity),
  ]);
  if ([...standalone, ...batches].some((operation) => operation.state === 'finalized')) {
    reportClaimed();
  }
} catch (error) {
  cleanup();
  throw error;
}
// Keep the listeners while waiting; also call cleanup() on cancellation or screen teardown.
```

Events are live notifications, not a replayable log. Reconcile persisted state after reconnecting
and give application-level waits a timeout or cancellation path. A `batch-mint-op:failed` event
does not necessarily end an automatic quote claim: the processor may subsequently claim that quote
through a standalone operation. A `mint-quote:updated` observation of payment is also not proof that
the claim has finalized. For reusable BOLT12/onchain quotes, track each finalized claim's operation
ID and amount rather than treating the first finalization as completion of the quote's lifetime.

For per-quote UI updates, `history:updated` covers both claim types with one entry per quote.
To preserve standalone automatic claims and their `mint-op:*` events during migration, set
`processors.mintOperationProcessor.batchMintQuotes: false` when initializing Coco (or pass
`batchMintQuotes: false` in `processors.mintOperationProcessor` at initialization). Explicit `coco.ops.mint.batch` calls
still emit batch events, and existing in-flight batches still recover as batches.

## Batch Mint Operations (`coco.ops.mint.batch`)

A Batch Mint Operation claims two or more Mint Quotes from one trusted mint in
one atomic NUT-29 request with one aggregate output set. It is a standalone
operation: it never creates, adopts or falls back to standalone mint
operations.

```ts
const operation = await coco.ops.mint.batch.execute({
  mintUrl,
  method: 'bolt11',
  members: [{ quoteId: first.quoteId }, { quoteId: second.quoteId }],
});

if (operation.state === 'executing') {
  // Ambiguous outcome: the request may have reached the mint. Recover later.
  await coco.ops.mint.batch.recovery.run();
}
```

- `execute({ mintUrl, method, members })` admits, prepares and submits the
  exact request in caller order. Each member is `{ quoteId, amount? }`;
  reusable (`bolt12`, `onchain`) members default to their full available
  amount, and `bolt11` members claim the quote amount. Every request carries
  `quote_amounts`.
- `get(operationId)`, `listByQuote({ mintUrl, quoteId })` and `listInFlight()`
  load persisted batches.
- `recovery.run()` recovers every `executing` batch. Startup recovery also runs
  it together with mint recovery.

`execute` rejects before persisting anything when the group has fewer than 2
or duplicate members, mixes methods or units, targets an untrusted mint, uses a
method the mint does not advertise for NUT-29 or advertises a malformed or
single-quote `max_batch_size` for (`unsupported_method`), exceeds the mint's
`max_batch_size` (capped at 100), or contains a member that is unclaimable,
mismatches its BOLT11 amount, has a nonterminal standalone mint operation, is
coordinated by an active Mint Swap, or lacks a Wallet-owned NUT-20 quote key.
Admission failures throw `BatchMintAdmissionError` (with a `reason`),
`UnknownMintError`, `MintQuoteKeyError` or `MintSwapChildOperationError`.

Outcomes:

- `finalized`: the complete proof set is saved, attributed to the batch.
- `failed`: the initial submission was definitively rejected, or recovery received a qualifying
  issuance rejection followed by an empty Restore response. Reservations are released; members
  can be claimed again if their quotes remain claimable.
- `executing`: the outcome remains unresolved and reservations are retained.

Recovery first checks for complete locally saved proofs, then replays the exact original batch
with the same members, amounts and outputs. It does not check quotes or allocate new outputs.
A complete valid response finalizes. Network errors, timeouts, server errors, malformed responses,
and other ambiguous replay results end that recovery run without Restore or reservation release.

An issuance-related rejection (outputs already signed, quote already issued, or CDK's duplicate
output response) triggers Restore of the persisted outputs. Complete valid unspent signatures
finalize; an explicitly empty response marks the batch failed unless matching proofs are already
saved locally. Partial, invalid, unavailable, pending or spent results keep it executing for a later
recovery run. Other replay rejections, such as changed batch limits or insufficient reusable quote
balance, also remain unresolved; Wallet Restore can recover already issued proofs for subsequent
local finalization.

The empty-result rule assumes the mint serializes competing requests and exposes committed
signatures before rejecting a replay for prior issuance. A mint that rejects early or returns stale
Restore results can cause a false failure requiring separate Wallet Restore. This is an accepted
mint compatibility assumption, not a timeout-based guarantee. Recovery adds no timer or internal
retry loop.

Each member keeps its own `type: 'mint'` history entry with its own `quoteId`,
`paymentRequest` and `amount`, the batch's state, `operationId` and
`batchMintOperationId` set to the batch ID, and the entry ID
`batch-mint:<batchId>:<ordinal>`.

Batches publish `batch-mint-op:executing`, `batch-mint-op:finalized` and
`batch-mint-op:failed` with the operation and its ordered members, after the
change commits. They never emit `mint-op:*` events.

Automatic claiming creates Batch Mint Operations by default, so a quote paid
while the processor runs may settle through these events rather than
`mint-op:*`. Use `ops.mint.batch.listByQuote({ mintUrl, quoteId })` alongside
`ops.mint.listByQuote` to find its claim, or set
`processors.mintOperationProcessor.batchMintQuotes: false`.

```ts
coco.on('batch-mint-op:finalized', ({ operation }) => {
  console.log(
    'Batch settled quotes',
    operation.members.map((member) => member.quoteId),
  );
});
```
