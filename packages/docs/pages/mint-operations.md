# Mint Operations

Mint operations track quote-backed issuance from operation preparation through
proof redemption. They are durable so apps can wait for remote payment, recover
after crashes, and avoid losing issued proofs.

Bare quote creation is durable quote state, not a value movement. It does not
create history; history starts when an operation exists.

## API Surface (`coco.ops.mint`)

The operation lifecycle API is exposed through `coco.ops.mint`:

- `prepare({ quote, amount })` reserves a canonical quote and saves a pending
  operation with its exact amount and outputs.
- `execute(operationOrId)` redeems an eligible quote and returns the latest operation state.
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
mint operation; call `coco.ops.mint.prepare(...)` when you want to redeem it.
Use `coco.on('mint-quote:updated', ...)` for live application quote state, and
use `mint-op:finalized`, `mint-op:failed`, or `coco.ops.mint.finalize(...)` for
issuance completion.

The invoice, offer or address is available at `quote.request`. The difference between
`quote.amountPaid` and `quote.amountIssued` describes the balance reported by the mint.
Coco also checks completed local issuance and existing reservations before preparing a claim.

## Operation States

Mint operations progress through the following states:

| State       | Description                                                               |
| ----------- | ------------------------------------------------------------------------- |
| `init`      | Legacy intent without outputs, cleaned up by recovery                     |
| `pending`   | The saved output plan reserves the quote, including before BOLT11 payment |
| `executing` | Redemption or recovery retains the reservation                            |
| `finalized` | Quote was issued and proofs were saved or recovered                       |
| `failed`    | The operation ended with confirmed non-issuance                           |

```
prepare -> pending -> executing -> finalized
              |           |
              +-----------+-----> failed
```

## Lifecycle Actions

| Action                      | Valid input state                                       | Resulting state                                 | Use when                                                       |
| --------------------------- | ------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------- |
| `prepare(...)`              | canonical quote                                         | `pending`                                       | You are ready to track a quote as a mint operation.            |
| `checkPayment(operationId)` | `pending`                                               | latest remote observation; may queue redemption | You want to update UI after the invoice may have been paid.    |
| `execute(operationOrId)`    | `pending`, `executing` or terminal                      | latest state, possibly still `pending`          | You know the quote is payable and want to redeem it now.       |
| `refresh(operationId)`      | any, actively checks `pending` and recovers `executing` | latest stored state                             | You are showing stale persisted state or a recovery screen.    |
| `finalize(operationId)`     | `pending`, `executing`, or terminal                     | terminal state when possible                    | You want one explicit call to settle or recover the operation. |

With the default mint watcher and processor enabled, apps usually do not need to
poll `refresh()` in the happy path. Coco watches all three methods by WebSocket
when available and by polling as a fallback. Show the payment request from the
quote, then render the operation state from events, hook state or `refresh(id)`.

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

A Wallet can have **one active operation per quote**. BOLT12 and on-chain quotes can
receive more payments while reserved. Each withdrawal needs a positive amount covered
by the confirmed quote balance. A fixed BOLT12 offer amount constrains each payment.
You can withdraw a different amount once the quote is funded. BOLT11 still allows
preparation for the invoice amount before payment.

Before reserving a new BOLT12 or on-chain draw, Coco checks the balance with the mint.
It can reuse accounting verified **less than 30 seconds ago** in the same Coco Session.
Creation and successful checks count, even when the balance is unchanged. After restart,
settlement or archive recovery, the mint must confirm the balance again. This applies to
manual preparation, automatic claiming and each member of a batch.

If a payment has just arrived and Coco still shows the previous balance, call
`coco.quotes.mint.refresh({ mintUrl, quoteId })` to check immediately. A required check
that fails leaves the quote free and allocates no outputs. Manual preparation reports the
error and automatic claiming defers that quote.

With automatic claiming enabled, Coco resumes an eligible pending operation and checks
for remaining value after standalone or batch settlement. A payment received while
a request is in flight can fund the next claim without another payment notification.
To choose every withdrawal amount yourself, set
`processors.mintOperationProcessor.autoClaimMintQuotes: false` for the session.

For example, after receiving 12 sats, withdraw 7 and then 5. Wait for the first
operation to finalize before preparing the second.

```ts
import { Amount } from '@cashu/cashu-ts';

const quote = await coco.quotes.mint.create({ mintUrl, method: 'onchain', unit: 'sat' });
showAddress(quote.request);

// After the payer sends funds, refresh the canonical quote.
const funded = await coco.quotes.mint.refresh({ mintUrl, quoteId: quote.quoteId });
const reported = funded.amountPaid.subtract(funded.amountIssued);
if (reported.greaterThanOrEqual(Amount.from(12))) {
  const first = await coco.ops.mint.prepare({ quote: funded, amount: 7 });
  const result = await coco.ops.mint.execute(first.id);
  if (result.state === 'finalized') {
    const second = await coco.ops.mint.prepare({ quote: funded, amount: 5 });
    await coco.ops.mint.execute(second.id);
  }
}
```

Coco uses the canonical quote even when the object passed to `prepare` is older.
Another wallet can spend value during the 30-second window. Standalone execution
always checks the balance again before submitting a reusable draw.

`MintAdmissionError` exposes a `reason` and `quoteId`. Neither rejection allocates outputs.

| Reason                 | Next step                                                                                                                                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quote_busy`           | Find the active request in `ops.mint.listByQuote({ mintUrl, quoteId })` and `ops.mint.batch.listByQuote({ mintUrl, quoteId })`. Resume the standalone operation with `ops.mint.refresh(id)` or run `ops.mint.batch.recovery.run()`. |
| `insufficient_balance` | Refresh the quote after payment and choose an amount covered by the available balance.                                                                                                                                              |

If another wallet consumes value after preparation, the existing operation can stay
`pending`. Its reservation, amount and outputs survive restart. Resume it after more
funds arrive. A timeout never releases an unresolved request.

## Recovery

`initializeCoco()` runs mint recovery automatically. Pending operations are
rechecked for trusted mints, and executing operations are recovered by checking
whether deterministic outputs were saved or can be restored. This runs even with
automatic claiming disabled.

### Upgrading wallets with outstanding requests

Close older writers before upgrading core and storage together. A single outstanding
request keeps its ID and outputs. A pending reusable draw from an older release may
already have reached the mint. Coco recovers it as `executing` and checks its outputs
even at zero balance. Use `ops.mint.recovery.run()` to retry an unresolved draw.

If several unfinished requests share a quote, the upgrade moves their output data
to a Restore archive. The old operations and their history entries disappear. This
includes an entire batch if any member overlaps. A Mint Swap keeps its exact
destination child. The upgrade preserves the quotes and never reuses output positions.

Before automatic claiming starts, Coco checks the archived outputs at trusted mints.
A complete set of unspent proofs is saved once. **A successful empty Restore deletes
the archived data too.** If the mint signs later, targeted recovery has ended and
[Wallet Restore](./bip39.md#restore) may be needed. Unavailable, partial or invalid
responses leave the data for another startup.

Coco never resubmits an archived request. It refreshes the affected quotes before
claiming the remaining balance. For example, if Restore recovers 8 of 20 paid sats
and the quote check fails, Coco waits for verification before reserving the remaining
12 sats. This also applies after restart, even if the archive entry is gone. With
automatic claiming off, use `ops.mint.prepare` to choose a new amount.

### Resuming an operation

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

For BOLT12 and on-chain batches, Coco skips the quote check when every member has
matching accounting verified less than 30 seconds ago in this Coco Session. If any
member needs verification, Coco checks **all members in one NUT-29 request**.
The verification window starts when the reply arrives. If verification expires during
preparation, Coco checks the whole group once more. This applies to explicit batches
and automatic claims. Fixed BOLT11 batches need no admission check.

`execute` rejects before reserving any member or allocating outputs when the group has fewer than 2
or duplicate members, mixes methods or units, targets an untrusted mint, uses a
method the mint does not advertise for NUT-29 or advertises a malformed or
single-quote `max_batch_size` for (`unsupported_method`), exceeds the mint's
`max_batch_size` (capped at 100), or contains a member that is unclaimable,
mismatches its BOLT11 amount, has a nonterminal standalone mint operation, is
coordinated by an active Mint Swap, or lacks a Wallet-owned NUT-20 quote key.
Admission failures can throw `BatchMintAdmissionError` (with a `reason`),
`UnknownMintError`, `MintQuoteKeyError` or `MintSwapChildOperationError`.
If Coco cannot verify every reusable member, it reports the transport or validation error.
A successful check can update quote balances even when admission later fails.
The batch reserves all its quotes together. A standalone reservation rejects the
group with `standalone_operation` and another batch's reservation with `unclaimable`.
A partial draw holds the entire quote until settlement.

For v3 outputs, every member needs a Wallet-owned lock. Each member's
`startingAmountIssued` records the mint's issued amount at admission, including zero.
The Wallet signs each input over the ordered members, their amounts and starting positions,
and the shared outputs. Legacy batches omit this field. Public admission of v3 keysets
remains disabled.

Outcomes:

- `finalized`: the complete proof set is saved, attributed to the batch.
- `failed` means the request failed before dispatch, the initial submission was definitively
  rejected, or recovery received a qualifying issuance rejection followed by an empty Restore
  response. Settlement releases every reservation and eligible members can be claimed again.
- `executing`: the outcome remains unresolved and reservations are retained.

Recovery first checks for complete locally saved proofs, then replays the exact original batch
with the same members, amounts, signing positions and outputs. It does not check quotes or
allocate new outputs. A missing v3 position prevents replay. A stale signature rejection
(`20008`) on replay leaves all members reserved, even after another payment.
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
