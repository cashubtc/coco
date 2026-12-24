# @cashu/coco-core

Modular, storage-agnostic core for working with Cashu mints and wallets.

- **Storage-agnostic**: Repositories are interfaces; bring your own persistence.
- **Typed Event Bus**: Subscribe to mint, proof, quote, and counter events with strong types.
- **High-level APIs**: `MintApi`, `WalletApi`, `AuthApi`, `PaymentRequestsApi`,
  `QuoteApi`, `HistoryApi`, `KeyRingApi`, and `manager.ops.*` for common flows.
- **Background watchers**: Optional services to track quote/payment and proof states.

## Install

```bash
npm install @cashu/coco-core
```

For a real application you will usually install a storage adapter alongside the
core package, for example `@cashu/coco-sqlite`, `@cashu/coco-indexeddb`, or
`@cashu/coco-expo-sqlite`. Bun applications can use `@cashu/coco-sqlite-bun`.

## Entry points

`@cashu/coco-core` publishes three documented import surfaces. Pick the narrowest
one that matches what you are building:

```ts
// App and React usage
import { initializeCoco, Amount, type Manager } from '@cashu/coco-core';

// Storage adapter implementations and adapter contract tests
import { type Repositories, serializeAmount } from '@cashu/coco-core/adapter';

// Plugin authors
import type { Plugin, PluginExtensions } from '@cashu/coco-core/plugin';
```

- Use the package root for app-facing wallet setup, manager APIs, public models,
  errors, amount helpers, events, logging, and config boundary types.
- Use `@cashu/coco-core/adapter` when you are writing persistence adapters or
  adapter contract tests. Repository contracts, persisted operation/domain
  shapes, and serialization helpers live there.
- Use `@cashu/coco-core/plugin` when you are writing extensions. Plugin
  lifecycle types, extension augmentation types, capability names, and plugin
  errors live there.

Concrete services, operation service classes, handler providers, transport
internals, `PluginHost`, and individual memory repository classes are
implementation details. They are not app-facing root API.

## Repository compatibility

Starting with **v3**, the repository implementation contract is a public, **unstable** extension
point. This policy does not apply retroactively to v2. Custom storage adapters remain supported:
implement `Repositories` from `@cashu/coco-core/adapter`, initialize your adapter, and pass it as
`repo` to `initializeCoco({ repo, seedGetter })`. This includes backends beyond the supplied
adapters, such as an independently implemented PostgreSQL adapter.

The unstable contract includes the `Repositories` aggregate, individual repository interfaces and
methods, transaction-scope interfaces, and types or helpers used exclusively to implement
repositories. These may change incompatibly in **minor or major releases**. **Patch releases must
preserve compatibility** with this contract. Every incompatible change must include an adapter
migration note explaining the affected interfaces, required implementation changes, and any
persistence migration needed.

This exception is scoped by the contract, not by the import path. Shared public domain models
(such as `CoreProof`), Wallet APIs, events, and declared plugin capabilities retain normal semantic
versioning guarantees even when repositories reference them or `/adapter` re-exports them. Their
incompatible changes require a major release. The supplied adapters' constructors, configuration,
initialization, and normal use through `initializeCoco` retain those guarantees too. Direct use
of their repository methods follows the unstable repository contract.

Adapter authors should declare the Coco versions they support and run the relevant
[`@cashu/coco-adapter-tests` conformance suites](../adapter-tests/README.md) against their actual
backend before expanding that range. Do not assume compatibility with future minor releases; for
example, an adapter validated for the 3.2 release line can declare `>=3.2.0 <3.3.0` rather than
`^3.2.0`. Use matching releases of core and the conformance package when validating an upgrade.

Unstable signatures do not relax transaction, durability, or recovery requirements. Adapters must
continue to satisfy the documented repository semantics. Compatibility with persisted wallet data
is assessed separately; changing an interface does not by itself permit dropping existing data or
operation recovery support.

See [ADR-0013](docs/adr/0013-keep-custom-adapters-with-scoped-compatibility.md) for the rationale.

## Timestamp units

Coco preserves the units defined by each boundary instead of coercing every timestamp to one unit:

| Value                                                | Unit                  | Notes                                                                                                              |
| ---------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Operation, history, and local quote lifecycle fields | Unix milliseconds     | Created from `Date.now()` unless a caller supplies the local clock value.                                          |
| Mint and keyset metadata fields                      | Whole Unix seconds    | Metadata refreshes round down; an `updatedAt` value of `0` means not yet refreshed.                                |
| Quote expiry and Remote Quote Update Time            | Protocol Unix seconds | Mint Quote `null`/`0` means no advertised expiry; Melt Quote and Mint Swap deadlines retain their existing policy. |
| Auth session `expiresAt`                             | Unix seconds          | OIDC `expires_in` is a duration in seconds and retains fractional precision; `0` is already expired.               |
| NUT-11 `locktime`                                    | Whole Unix seconds    | The value is passed through as protocol data.                                                                      |
| Names ending in `Ms`                                 | Millisecond durations | Monotonic `performance.now()` values are elapsed milliseconds, never epoch timestamps.                             |

The supplied SQL and IndexedDB adapters persist Send, Melt, Mint, Receive and Payment Request
Receive operation rows at whole-second precision and hydrate their public operation/history
timestamps back to Unix milliseconds. Subsecond precision is therefore not guaranteed across
persistence for those records; this is current behavior and requires no data migration.

## Mint Swap operations

Mint Swap moves an exact sat amount between two distinct trusted mints using BOLT11. Its API is
available without feature configuration:

```ts
const manager = await initializeCoco({
  repo: repos,
  seedGetter,
});
const operation = await manager.ops.mintSwap.prepare({
  id: 'caller-stable-swap-id',
  sourceMintUrl: 'https://source.example',
  destinationMintUrl: 'https://destination.example',
  destinationAmount: { amount: 100, unit: 'sat' },
  sourceDebitCap: { amount: 110, unit: 'sat' },
});
// Inspect operation.state and, when prepared, its sourceDebitBounds before approving payment.
if (operation.state === 'prepared') await manager.ops.mintSwap.execute(operation.id);
const outcome = await manager.ops.mintSwap.waitForOutcome(operation.id, { timeoutMs: 30_000 });
```

The persisted operation is authoritative. Reusing an ID requires the same normalized intent.
Preparation does not pay; `execute` explicitly authorizes the initial source payment. `get` and
`listActive` read locally. `refresh(id)` and `recovery.run()` reconcile existing work, including
finishing persisted preparation, without paying an untouched prepared source. They may recover
already-authorized source work and redeem funded destination value.

Coco packages are intended to be used with lock-step versioning; Mint Swap has no separate API
activation flag. Automatic parent recovery is enabled by default. To use only explicit parent
recovery, set `processors.mintSwapOperationProcessor.disabled: true`. That skips automatic parent
startup passes and timers while keeping preparation, execution, reads, cancellation and
explicit recovery available. Ordinary Mint/Melt recovery retains its own configuration.
The processor options `processIntervalMs` (1000), `sweepIntervalMs` (30000) and `batchSize` (25)
control scanning, not persisted retry/backoff policy. The processor registers parent-owned quote
interests with the existing Mint/Melt watchers, including parents whose recovery deadline is still
in the future. Watchers commit canonical quote observations; the parent then coordinates eligible
recovery using those observations and shared child locks. Exact authorized recovery interests
remain observable after trust revocation without trusting the mint again.

Watchers and processors are selected at initialization for the whole Coco Session. Omitting a
watcher removes its routine quote observation: parent coordination, `refresh(id)` and
`recovery.run()` still work, but periodic parent scans do not poll quotes in its place. Bounded
startup recovery can still observe unresolved quotes, and releasing source inputs requires fresh
`UNPAID` confirmation under the shared source child lock even when the watcher is omitted. A parent
that needs other new quote evidence stays recoverable until a caller supplies it through refresh
or recovery. `ensureSubscriptions()` repairs networking without restarting owners or running
recovery. Mint-provided Retry-After delays remain a lower bound on the next automatic attempt.

`cancel(id)` records intent and returns the actual state. An ambiguous source can remain pending;
a paid source recovers forward. Cancellation can still incur a completed pre-swap fee. A
`needs_attention` outcome requires inspection and is not successful settlement. A waiter timeout
only ends observation; it never cancels, executes or recovers the swap. Waiters support `signal`
and `pollIntervalMs`, and reject on disposal, a missing operation or a read failure.
The timeout includes a final local read. Disposal drains admitted commands and local subscription repair
before completing.

`mint-swap:updated` carries `{ operationId, revision, state }` after commit and lock release.
Quote and metadata updates committed by a parent command are also published after its locks are
released, so listeners can await a refresh of that parent.
Hints can be lost, duplicated by application delivery, or arrive out of order; reload and retain
the newest revision. Waiters keep polling even without events.

Use one effect-driving Coco Session per Wallet store. Manager shares child locks with ordinary
Mint/Melt services; Core does not enforce a universal cross-process singleton. Reuse host session
guards (such as Cocod's state-directory lease); React initialization guards apply per provider.
Mint Swap exclusively coordinates its children while it is active: ordinary Mint/Melt commands that
would change a child or use its quote reject with `MintSwapChildOperationError`; pass its
`parentOperationId` to `ops.mintSwap`. Reads keep returning children. Once the parent is terminal or
`needs_attention`, its children return to ordinary resolution, but no ordinary command pays its
source (`parentStopped: true`). See [ADR-0020](https://github.com/cashubtc/coco/blob/master/packages/core/docs/adr/0020-mint-swap-exclusively-coordinates-its-children.md).
History projection and React Mint Swap hooks are outside this slice.

## Protocol Support

| NUT    | Feature                                     | Support                             |
| ------ | ------------------------------------------- | ----------------------------------- |
| 00–06  | Core protocol, keys, swap, mint, melt, info | Yes                                 |
| 07     | Proof state check                           | Yes                                 |
| 08     | Lightning fee return                        | Yes                                 |
| 09     | Restore                                     | Yes                                 |
| 10, 11 | Spending conditions, P2PK                   | Yes                                 |
| 12     | DLEQ proofs                                 | Yes                                 |
| 13     | Deterministic secrets                       | Yes                                 |
| 14     | HTLCs                                       | No                                  |
| 15     | Multi-path payments                         | No                                  |
| 16     | Animated QR codes                           | No                                  |
| 17     | WebSocket subscriptions                     | Yes                                 |
| 18     | Payment requests                            | Yes                                 |
| 19     | Cached responses                            | No                                  |
| 20     | Signed mint quotes                          | Yes                                 |
| 21, 22 | Clear and blind authentication              | Yes                                 |
| 23     | BOLT11                                      | Yes                                 |
| 24     | HTTP 402 payment required                   | Not in core; implemented by `cocod` |
| 25     | BOLT12                                      | Yes                                 |
| 26     | Bech32m payment request encoding            | Yes                                 |
| 27, 28 | Nostr mint backup, pay-to-blinded-key       | No                                  |
| 29     | Batch minting                               | Yes                                 |
| 30     | Onchain                                     | Yes                                 |

## Quick start

```ts
import { initializeCoco, MemoryRepositories, ConsoleLogger } from '@cashu/coco-core';

// Provide a deterministic 64-byte seed for wallet key derivation
const seedGetter = async () => seed;

const repos = new MemoryRepositories();
const logger = new ConsoleLogger('example', { level: 'info' });

const manager = await initializeCoco({
  repo: repos,
  seedGetter,
  logger,
});

// Subscribe to events (typed)
const unsubscribe = manager.on('counter:updated', (c) => {
  console.log('counter updated', c);
});

// Register a mint
await manager.mint.addMint('https://nofees.testnut.cashu.space');

// Create a mint quote, prepare an operation, pay externally, then redeem
const quote = await manager.quotes.mint.create({
  mintUrl: 'https://nofees.testnut.cashu.space',
  amount: 100,
  method: 'bolt11',
});

const pendingMint = await manager.ops.mint.prepare({
  quote,
  amount: 100,
});

const completed = new Promise<void>((resolve, reject) => {
  let offFinalized = () => {};
  let offFailed = () => {};
  const cleanup = () => {
    offFinalized();
    offFailed();
  };

  offFinalized = manager.on('mint-op:finalized', ({ operationId }) => {
    if (operationId !== pendingMint.id) return;
    cleanup();
    resolve();
  });
  offFailed = manager.on('mint-op:failed', ({ operationId, operation }) => {
    if (operationId !== pendingMint.id) return;
    cleanup();
    reject(new Error(operation.terminalFailure?.reason ?? operation.error ?? 'Mint failed'));
  });
});

// pay pendingMint.request externally; default processors finalize after payment
await completed;

// Check balances
const balances = await manager.wallet.balances.byMint();
const total = await manager.wallet.balances.total();
console.log('balances', balances);
console.log('wallet total', total.total);

// Inspect spendable vs reserved funds explicitly when needed
console.log('spendable balance', balances['https://nofees.testnut.cashu.space']?.spendable ?? 0);
console.log('reserved balance', balances['https://nofees.testnut.cashu.space']?.reserved ?? 0);
```

### Watchers & processors (optional)

Select Background Watchers and Background Processors once for the Coco Session:

```ts
const manager = await initializeCoco({
  repo,
  seedGetter,
  watchers: { proofStateWatcher: { disabled: true } },
  processors: {
    mintOperationProcessor: { processIntervalMs: 3000, batchMintQuotes: true },
  },
});

// Final session cleanup
await manager.dispose();
```

Selection and options remain fixed. Omitted config uses defaults; `disabled: true` omits that owner
for the entire session. All six enable/disable pairs have been removed. One-time startup Operation
Recovery still runs even when every owner is disabled; Mint Swap automatic recovery retains its own
selection. Explicit operation/recovery APIs remain available. No persistence migration is needed.
See [fixed-owner migration](../docs/pages/watchers-processors.md#fixed-owner-migration).

### initializeCoco options

`initializeCoco` sets up repositories, plugins, watchers, and processors for you. You can configure it via `CocoConfig`:

- `repo`: `Repositories` implementation (required)
- `seedGetter`: async seed provider (required)
- `logger`: optional logger (defaults to `NullLogger`)
- `webSocketFactory`: optional WebSocket factory
- `plugins`: optional plugin list
- `watchers`: select watcher services for the session (`mintOperationWatcher`, `meltQuoteWatcher`,
  `proofStateWatcher`)
- `processors`: select processors (`mintOperationProcessor`, `meltSettlementProcessor`, `mintSwapOperationProcessor`)
  and tune intervals
- `subscriptions`: polling intervals for hybrid WebSocket + polling (`slowPollingIntervalMs`, `fastPollingIntervalMs`)

## Architecture

- `Manager` is the app-facing facade. It exposes `mint`, `wallet`, `auth`,
  `quotes`, `paymentRequests`, `ops`, `history`, and `keyring` APIs plus session disposal and networking repair.
- `initializeCoco` wires the manager from a `CocoConfig`, including
  repositories, seed access, logging, subscriptions, plugins, watchers, and
  processors.
- `manager.ops.*` is the supported surface for recoverable send, receive, mint,
  and melt lifecycles.
- `manager.quotes.mint` and `manager.quotes.melt` expose canonical quote lookup,
  creation, and refresh workflows.
- `manager.on(...)` exposes typed `CoreEvents`, including
  operation, proof, quote, history, mint, and auth-session events.

### Storage

Initialize Coco with the built-in storage adapter for your runtime. The package root also exports
`MemoryRepositories` for in-memory tests and examples. See [Storage Adapters](../docs/pages/storage-adapters.md)
for setup and storage-security guidance.

## Public API surface

### Manager

Create a Manager with `initializeCoco(config)` or the equivalent `Manager.create(config)`. Its
constructor is private.

- `mint`, `wallet`, `auth`, `quotes`, `paymentRequests`, `ops`, `history`, and
  `keyring`
- `ext: PluginExtensions` from `@cashu/coco-core/plugin`
- `on/once/off` for `CoreEvents`
- `waitForMintOperationProcessor()`
- `ensureSubscriptions(): Promise<void>`
- `use(plugin: Plugin): void` with `Plugin` from `@cashu/coco-core/plugin`
- `dispose(): Promise<void>`

`ensureSubscriptions()` is the app-foreground networking repair hook. It replaces sockets even when
apparently alive, replays current subscriptions, and ensures polling schedules run. Overlapping calls
coalesce. The promise resolves after local initiation, without waiting for remote connectivity,
catch-up or operation completion; offline calls are safe. Current callbacks and owner settings are
preserved. It does not restart watchers/processors, rediscover interests, or run Operation Recovery.
Already-started polling may still commit observations and normal delivery may advance operations.

This replaces the removed `pauseSubscriptions()` / `resumeSubscriptions()` APIs and
`subscriptions:paused` / `subscriptions:resumed` events. The application owns foreground repair and plugin synchronization.
There is no equivalent coordinated background quieting API: removing a background pause leaves
enabled polling and work running. Owner configuration is fixed at initialization; `dispose()` is final shutdown. Import preparation
and temporary background suspension require separate decisions. App-owned plugin synchronization,
and catch-up must remain explicit. Standalone Mint
and Batch Mint recovery formerly run by resume are now independent explicit calls to
`ops.mint.recovery.run()` and `ops.mint.batch.recovery.run()` when needed. See the
[foreground and transport migration guide](../docs/starting/subscriptions.md).

### OpsApi

`manager.ops` is a plain object typed as `OpsApi`. Import `OpsApi` with `import type`.
The runtime `OpsApi` constructor has been removed. If you previously grouped existing
operation interfaces with `new OpsApi(send, receive, mint, melt, mintSwap)`, use an object instead:

```ts
import type { OpsApi } from '@cashu/coco-core';

const ops: OpsApi = { send, receive, mint, melt, mintSwap };
```

Use `manager.ops` directly when working with a Coco Session.

- `send`: `prepare`, `execute`, `get`, `listPrepared`, `listInFlight`,
  `refresh`, `cancel`, `reclaim`, plus `recovery` and `diagnostics`
- `receive`: `prepare`, `execute`, `get`, `listPrepared`, `listInFlight`,
  `refresh`, `cancel`, plus `recovery` and `diagnostics`
- `mint`: `prepare`, `execute`, `get`, `listByQuote`,
  `listPending`, `listInFlight`, `checkPayment`, `refresh`, `finalize`, plus
  `recovery` and `diagnostics`. Built-in methods: `bolt11`, `onchain`,
  `bolt12`.
- `mint.batch`: `execute({ mintUrl, method, members })`, `get`, `listByQuote`,
  `listInFlight`, plus `recovery`. A Batch Mint Operation claims two or more
  quotes from one trusted mint, method and unit in one atomic NUT-29 request,
  with no fallback to standalone mint operations. Admission failures reject
  before anything is persisted; an ambiguous outcome returns the batch still
  `executing` for `recovery.run()`. Each member keeps its own `type: 'mint'`
  history entry (`batchMintOperationId` set to the batch ID), and batches publish
  `batch-mint-op:executing | finalized | failed` instead of `mint-op:*` events.
  Automatic claiming uses Batch Mint Operations too unless
  `processors.mintOperationProcessor.batchMintQuotes` is `false`; see
  [Coco config](../docs/pages/coco-config.md).
  See [Mint Operations](../docs/pages/mint-operations.md#batch-mint-operations-coco-ops-mint-batch).
- `melt`: `prepare`, `execute`, `get`, `getByQuote`, `listByQuote`,
  `listPrepared`, `listInFlight`, `refresh`, `cancel`, `reclaim`, `finalize`,
  plus `recovery` and `diagnostics`. Built-in methods: `bolt11`, `bolt12`,
  `onchain`.

Mint and melt quote lookups use `QuoteIdentity`, the methodless object shape
`{ mintUrl, quoteId }`:

```ts
const mintIdentity = { mintUrl: mintQuote.mintUrl, quoteId: mintQuote.quoteId };

await manager.quotes.mint.get(mintIdentity);
await manager.quotes.mint.refresh(mintIdentity);
await manager.ops.mint.listByQuote(mintIdentity);

const meltIdentity = { mintUrl: meltQuote.mintUrl, quoteId: meltQuote.quoteId };

await manager.quotes.melt.get(meltIdentity);
await manager.quotes.melt.refresh(meltIdentity);
await manager.ops.melt.getByQuote(meltIdentity);
await manager.ops.melt.listByQuote(meltIdentity);
```

Operation preparation accepts structural quote refs. `MintQuoteRef` and
`MeltQuoteRef` are `{ mintUrl, quoteId, method }`, and full canonical quote
objects already satisfy those types. Mint prepare uses
`prepare({ quote, amount })`; BOLT melt prepare uses `prepare({ quote })`; and
onchain melt prepare uses `prepare({ quote, feeIndex })`. Public operation
prepare inputs do not accept sibling `unit`, `method`, or `methodData` fields;
those details are derived from canonical quote storage.

### MintApi

- `addMint(mintUrl: string, options?: { trusted?: boolean }): Promise<{ mint: Mint; keysets: Keyset[] }>`
- `getMintInfo(mintUrl: string): Promise<MintInfo>`
- `isTrustedMint(mintUrl: string): Promise<boolean>`
- `getAllMints(): Promise<Mint[]>`
- `getAllTrustedMints(): Promise<Mint[]>`
- `trustMint(mintUrl: string): Promise<void>`
- `untrustMint(mintUrl: string): Promise<void>`

Trust changes, including `addMint()` with a different `trusted` value for a Known Mint, commit
before Coco refreshes stale metadata. If that refresh fails, the trust change still succeeds and
publishes the stored metadata; only a mint with no stored metadata propagates the refresh failure.

Before publishing `mint:untrusted`, Coco closes that mint's subscriptions and discards collected
automatic claims for it. Enabled watchers finish local setup for the exact quotes still authorized
for Mint Swap recovery. Setup failures are logged and the command does not wait for remote
acknowledgement. Recovery leaves the mint untrusted.

A keyset rejection (NUT-00 codes 12000–12999) invalidates the mint's cached Wallet Instance.
The next metadata check refreshes the mint even within the usual five-minute cache lifetime.
Coco verifies signing points and keyset IDs before choosing an active keyset for the requested
unit and operation. It prefers the newest eligible version, then the lowest input fee, then the
latest final expiry. Expiry breaks ties only. Each Mint or Batch Mint request uses one signing
keyset. Public operations still exclude Cashu v3 (`02`) keysets.

If the mint omits a known keyset from `/v1/keysets`, Coco marks it inactive (`active: false`) and
retains its keys for spending inputs, calculating fees, Restore and late Melt change. If an
advertised keyset fails verification, Coco keeps its last verified metadata unchanged. Missing,
invalid, wrong-unit or incompatible keys block submission without authorizing replacement.

A prepared Send, Receive or Melt that needs an inactive output keyset rejects with
`OutputKeysetInactiveError` and stays cancellable. The one-shot `wallet.receive()` helper cancels
the prepared Receive automatically. A standalone Mint with a claimable quote can be replaced
after its never-submitted plan fails on an inactive keyset or its first submission receives a
definitive 12001–12003 rejection. Allocated counters remain consumed. An ambiguous submission
keeps its exact request, and a completed BOLT11 quote uses Restore without another issuance
request. A funded Mint Swap keeps its pending destination and original outputs if their keyset
retires.

### WalletApi

- `receive(token: Token | string): Promise<void>`
- `balances.byMint(scope?: { mintUrls?: string[]; units?: string[]; trustedOnly?: boolean }): Promise<BalancesByMint>`
- `balances.byMintAndUnit(scope?: { mintUrls?: string[]; units?: string[]; trustedOnly?: boolean }): Promise<BalancesByMintAndUnit>`
- `balances.byUnit(scope?: { mintUrls?: string[]; units?: string[]; trustedOnly?: boolean }): Promise<BalancesByUnit>`
- `balances.total(scope?: { mintUrls?: string[]; units?: string[]; trustedOnly?: boolean }): Promise<BalanceSnapshot>`
- `balances.totalByUnit(scope?: { mintUrls?: string[]; units?: string[]; trustedOnly?: boolean }): Promise<BalancesByUnit>`
- `restore(mintUrl: string, options?: { units?: string[] }): Promise<void>`
- `sweep(mintUrl: string, bip39seed: Uint8Array, options?: { units?: string[] }): Promise<SweepReport>`
  (`bip39seed` must be a 64-byte `Uint8Array`)
- `decodeToken(tokenString: string, mintUrl?: string): Promise<Token>`
- `encodeToken(token: Token, opts?: { removeDleq?: boolean }): string`
- `encodePaymentRequest(paymentRequest: PaymentRequest, version?: 'creqA' | 'creqB'): string`

Sweep returns `{ mintUrl, keysets }`. Each keyset result identifies its `keysetId` and `unit`,
with status `transferred`, `noop`, `skipped`, `failed`, or `unresolved`. Pending observations are
reported as `pending: { count, amount }`; skips distinguish `pending` from `uneconomic`.
A transferred result includes `received`, `fee`, and `receiveOperationId`. All amounts are cashu-ts
`Amount` values in that result's unit. Discovery failures may have no pending observations.

Sweep returns the complete report even when all keysets fail or remain unresolved. Callers must
inspect every status; a resolved call does not imply a successful transfer. Input validation and
mint setup failures still reject before keyset processing.
Inspect unresolved Receive IDs through `ops.receive` before retrying. Receive owns
exchange recovery and ordinary Receive history; Sweep does not resume unvisited keysets after
restart or deduplicate a later sweep against unresolved exchanges. See the [Sweep guide](../docs/pages/bip39.md#sweep).

### AuthApi

- `startDeviceAuth(mintUrl: string)`
- `login(mintUrl, tokens): Promise<AuthSession>`
- `restore(mintUrl): Promise<boolean>`
- `logout(mintUrl): Promise<void>`
- `getSession(mintUrl): Promise<AuthSession>`
- `hasSession(mintUrl): Promise<boolean>`
- `getAuthProvider(mintUrl): AuthProvider | undefined`
- `getPoolSize(mintUrl): number`

### PaymentRequestsApi

- `parse(paymentRequest: string, options?: { amount?: UnitAmountLike }): Promise<ResolvedPaymentRequest>`
- `prepare(request: ResolvedPaymentRequest, options: { mintUrl: string; amount?: UnitAmountLike }): Promise<PreparedPaymentRequest>`
- `execute(transaction: PreparedPaymentRequest): Promise<PaymentRequestExecutionResult>`
- `incoming.create(input: CreateIncomingPaymentRequestInput): Promise<PaymentRequestReceiveOperation>`

`parse()` and `prepare()` reject a request locked only with `nutroot` with a `PaymentRequestError`,
because Coco locks a payment only through the request's NUT-10 option. A request that carries both
is paid through its NUT-10 lock. A request that specifies `supportedMethods` (`sm`) stays
inspectable in `parse()` with `payableMints: []` and is rejected with `PaymentRequestError` by
`prepare()`.

### QuoteApi

- `mint.create(...)`, `mint.import(...)`, `mint.get({ mintUrl, quoteId })`
- `mint.listPending({ method? })`, `mint.refresh({ mintUrl, quoteId })`
- `melt.create(...)`, `melt.get({ mintUrl, quoteId })`
- `melt.listPending({ method? })`, `melt.refresh({ mintUrl, quoteId })`

For new BOLT11 quotes, `manager.quotes.mint.create` locks each quote to a fresh,
persisted Wallet key when the mint advertises NUT-20. Pass `locked: true` to
require NUT-20 or `locked: false` to request an unlocked quote. Existing quotes
keep their original locks or remain unlocked.

Quote refreshes persist canonical quote snapshots before emitting
`mint-quote:updated` or `melt-quote:updated`. Use `manager.on(...)` for live
application flows and operation APIs when a mint or melt should be finalized.

### HistoryApi

- `getPaginatedHistory(offset?: number, limit?: number): Promise<HistoryEntry[]>`
- `getHistoryEntryById(id: string): Promise<HistoryEntry | null>`
- `getOperationIdForHistoryEntry(id: string): Promise<string | null>`

### KeyRingApi

- `generateKeyPair(dumpSecretKey?: boolean): Promise<{ publicKeyHex: string } | Keypair>`
- `addKeyPair(secretKey: Uint8Array): Promise<Keypair>`
- `removeKeyPair(publicKey: string): Promise<void>`
- `getKeyPair(publicKey: string): Promise<Keypair | null>`
- `getLatestKeyPair(): Promise<Keypair | null>`
- `getAllKeyPairs(): Promise<Keypair[]>`

### Subscriptions in Node vs browser

`Manager` will auto-detect a global `WebSocket` if available (e.g., browsers).
In non-browser environments, provide a `webSocketFactory` through
`initializeCoco`. App code should not need transport
internals.

Mint quote callbacks from `manager.subscriptions.subscribe` and `subscribeBatch` receive frozen
snapshots over both WebSocket and polling. Subscribers and watchers can share a snapshot. To
redact a field, make a copy with `{ ...quote, request: '[redacted]' }`.

For BOLT11, BOLT12 and on-chain quotes, Coco trims and lowercases `unit`. The counters
`amount_paid` and `amount_issued` and any numeric quote `amount` are cashu-ts `Amount` values.
For example, use `quote.amount_paid.isZero()` to check for zero. Coco derives BOLT11 `state`
from the counters even if the mint reports a different state. A legacy BOLT11 quote without
counters supplies them through its fixed amount and state.

`SubscriptionManager` is a pure transport: it filters observations by active subscription filters
and delivers every valid WebSocket notification and poll snapshot without transport-level
deduplication (watchers and `QuoteLifecycle` handle idempotency against persisted state). When the
last subscription for a mint unsubscribes, its idle transport channel (socket and poller) closes
automatically.

## Core events

**Listener migration** — Coco starts all listeners synchronously in registration order, including
application and plugin listeners. Coco no longer waits for their promises. A listener can await
a command on the same operation or mint.
Application listeners can also await `manager.dispose()`. If a caller needs a listener's result,
track and await it explicitly. Neither command completion nor disposal guarantees that listener
work has finished. Plugin lifecycle hooks and returned cleanups remain awaited.
See [Event delivery](../docs/starting/subscriptions.md#event-delivery).

**Automatic-claiming migration:** batching is enabled by default. A quote waiter listening only
for `mint-op:finalized` can hang even after the processor successfully claims the payment through
a batch. Listen for both `mint-op:finalized` and `batch-mint-op:finalized`, match by mint URL and
quote ID, and reconcile persisted claims after subscribing. Alternatively, configure
`processors.mintOperationProcessor.batchMintQuotes: false` for standalone automatic claims.
Explicitly prepared standalone operations still emit `mint-op:*`. See
[Awaiting automatically claimed payments](../docs/pages/mint-operations.md#awaiting-automatically-claimed-payments)
for an example and failure-handling guidance.

See the `CoreEvents` type for the full, current event map. Common events
include:

- `mint:added` → `{ mint, keysets }`
- `mint:updated` → `{ mint, keysets }`
- `mint:trusted` → `{ mintUrl }`
- `mint:untrusted` → `{ mintUrl }`
- `counter:updated` → `Counter`
- `proofs:saved` → `{ mintUrl, keysetId, proofs }`
- `proofs:state-changed` → `{ mintUrl, secrets, state }`
- `proofs:deleted` → `{ mintUrl, secrets }`
- `proofs:wiped` → `{ mintUrl, keysetId }`
- `proofs:reserved` → `{ mintUrl, operationId, secrets, amount }`
- `proofs:released` → `{ mintUrl, secrets }`
- `mint-quote:updated` → `{ mintUrl, method, quoteId, quote }`
- `melt-quote:updated` → `{ mintUrl, method, quoteId, quote }`
- `mint-op:pending` → `{ mintUrl, operationId, operation }`
- `mint-op:executing` → `{ mintUrl, operationId, operation }`
- `mint-op:finalized` → `{ mintUrl, operationId, operation }`
- `mint-op:failed` → `{ mintUrl, operationId, operation }`
- `batch-mint-op:executing` → `{ mintUrl, operationId, operation }` (ordered `operation.members`)
- `batch-mint-op:finalized` → `{ mintUrl, operationId, operation }` (ordered `operation.members`)
- `batch-mint-op:failed` → `{ mintUrl, operationId, operation }` (ordered `operation.members`)
- `send:prepared` → `{ mintUrl, operationId, operation }`
- `send:pending` → `{ mintUrl, operationId, operation, token }`
- `send:finalized` → `{ mintUrl, operationId, operation }`
- `send:rolled-back` → `{ mintUrl, operationId, operation }`
- `receive-op:prepared` → `{ mintUrl, operationId, operation }`
- `receive-op:finalized` → `{ mintUrl, operationId, operation }`
- `receive-op:rolled-back` → `{ mintUrl, operationId, operation }`
- `history:updated` → `{ mintUrl, entry }`
- `melt-op:prepared` → `{ mintUrl, operationId, operation }`
- `melt-op:pending` → `{ mintUrl, operationId, operation }`
- `melt-op:finalized` → `{ mintUrl, operationId, operation }`
- `melt-op:rolled-back` → `{ mintUrl, operationId, operation }`
- `auth-session:updated` / `auth-session:deleted` / `auth-session:expired`

## Plugins

Trusted plugins receive Coco's safe consumer APIs and registration hooks on `PluginContext`,
using the same `mint`, `wallet`, `history`, `ops`, `quotes`, `paymentRequests`, and event
subscription methods as an application.

```ts
import type { Plugin } from '@cashu/coco-core/plugin';

const balancePlugin: Plugin = {
  name: 'balances',
  onInit(ctx) {
    ctx.registerExtension('balances', {
      total: ctx.wallet.balances.total.bind(ctx.wallet.balances),
    });
  },
};
const manager = await initializeCoco({ repo: repos, seedGetter, plugins: [balancePlugin] });
await manager.dispose();
```

See the [plugin authoring guide and migration table](../docs/pages/plugins.md) for the full
`PluginContext` surface and service-map migration guide.

### Error handling

- Ordinary errors thrown in `onInit` or `onReady` are caught and logged to the console with the plugin name. Extension registration conflicts propagate as `ExtensionRegistrationError`.
- During plugin disposal, all `onDispose` hooks and registered cleanup functions are attempted. Failures are collected and disposal rejects with an `AggregateError`; `manager.dispose()` propagates that failure.

## Exports

From the package root (`@cashu/coco-core`), for app and React usage:

- `Manager`, `initializeCoco`, `CocoConfig`
- `MemoryRepositories`
- Public APIs including `MintApi`, `WalletApi`, `AuthApi`, `PaymentRequestsApi`,
  `QuoteApi`, and the operation-oriented APIs
- Public models, errors, API inputs/results, and operation result types
- Events: `CoreEvents`, `EventHandler`
- Types: `CoreProof`, `ProofState`, `BalanceQuery`, `BalanceSnapshot`,
  `BalancesByMint`, `BalanceBreakdown`, `BalancesBreakdownByMint`
- Logging: `ConsoleLogger`, `Logger`
- Helpers: `getEncodedToken`, `getDecodedToken`, `normalizeMintUrl`
- Amount/unit helpers and intentional `@cashu/cashu-ts` re-exports such as `Amount`
- Config boundary types: `WebSocketLike`, `WebSocketFactory`

From the adapter subpath (`@cashu/coco-core/adapter`), for storage adapter
implementations and adapter contract tests:

- Repository contracts, transaction scope types, persisted operation/domain types, and
  adapter serialization helpers for storage implementations

From the plugin subpath (`@cashu/coco-core/plugin`), for extension authors:

- Plugin author types: `Plugin`, `PluginContext`, `PluginExtensions`,
  `PaymentRequestReceiveTransportHandler`, `PaymentRequestReceiveTransportCreateInput`, `Cleanup`, `CleanupFn`
- Plugin errors: `DuplicatePluginRegistrationError`, `ExtensionRegistrationError`

The package root (`@cashu/coco-core`) is the supported public import path unless
`package.json` explicitly lists a subpath export. Documented public symbols must be
reachable from the root or from a listed subpath. Internal barrels such as source
folder indexes are private unless the export map and docs explicitly make them public.
