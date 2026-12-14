# Watchers and Processors

`initializeCoco()` selects all Background Watchers and Background Processors by default.
Selection **and options are fixed for the lifetime of that Coco Session**. Set `disabled: true`
to omit an owner for the entire session. There are no runtime enable/disable controls.

After plugins and legacy Mint Quote import, Coco starts the selected ordinary watchers and
processors, runs one session repair, resumes transports for active incoming payment requests and
starts the selected Mint Swap processor. Even with every owner disabled, startup can contact
mints to repair interrupted operations, including due Mint Swaps.

Watchers observe the mint and persist canonical evidence before notifying processors. Processors
reassess persisted evidence at startup and on runtime events; event payloads do not override current
Wallet state. Mint and Melt watchers and processors can be selected independently at initialization. With a processor
enabled and its watcher disabled, cached evidence or an explicit quote refresh can drive advancement.
With only the watcher enabled, observations update quotes without automatically advancing operations.
With both disabled, explicit operation APIs such as `refresh()` and `checkPayment()` remain available.

To disable them during initialization with `initializeCoco()`:

```ts
const coco = await initializeCoco({
  repo,
  seedGetter,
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
});
```

## Session reconciliation

**Manually driven apps** should call `await coco.reconcile()` to catch up on payments missed while
closed. Startup now performs only the repair phase. Selected owners can independently poll or act
on cached evidence during startup.

1. Repair resolves interrupted work and local inconsistencies. It can complete pending Sends from
   local spent evidence and replay authorized requests. Incoming payment attempts and standalone
   Receives share one Receive sweep. Repair leaves untouched prepared payments and unstarted Mint
   issuance alone. Call `await coco.reconcile({ mode: 'repair' })` to repeat just this phase.
2. Full reconciliation (the default) also checks remaining pending Sends, settles or checks pending
   Melts, observes eligible Mint Quotes and advances existing pending Mint Operations. It checks
   due Mint Swaps and can redeem funded destinations. A paid Mint Quote without an operation
   remains available for an explicit or automatic claim.

Full reconciliation groups compatible Mint Quote checks by mint and method using NUT-29. A
definitive batch downgrade switches outstanding checks to rate-limited individual requests in
the same pass. `coco.quotes.mint.refresh({ mintUrl, quoteId })` always checks just that quote.
Use `coco.ops.mint.refresh(id)` to advance one operation.

Overlapping calls share work. A full call during repair adds pending checks. Repair callers
return when repair finishes. Repair requested during pending checks waits and joins one new
repair pass. Each pass finishes its own work without rescanning for newly created operations
or waiting for automatic claims. A mint failure can leave work pending while other mints
progress. Discovery failures reject the affected phase. Disposal drains reconciliation and
rejects new calls.

The existing `ops.*.recovery.run()` calls keep their family scope. Session reconciliation
replaces the removed Manager helpers `recoverPendingMintOperations()` and
`recoverPendingPaymentRequestReceiveAttempts()`.

## MintOperationProcessor

This module discovers locally claimable Mint Quotes and pending Mint Operations at startup, including
operations whose canonical quotes are already complete. It reassesses canonical accounting on quote
updates and newly pending operation events. It supports BOLT11, BOLT12 and onchain quotes, including
reusable quotes with remaining claimable value. Executing an eligible transition may issue proofs or
restore previously issued outputs; those effects are separate from observing quote state.

`autoClaimMintQuotes: false` suppresses the processor's startup and runtime automatic quote claims;
disabling the processor omits them for the whole session. Either way, explicit quote and operation
APIs remain available. `ops.mint.refresh(id)` can contact the mint and completes an eligible pending
Mint Operation.

Automatic claims run on processing triggers: startup discovery, a quote update and a newly pending
Mint Operation. If a paid Quote Observation commits and its automatic claim fails before the Mint
Operation enters execution, an identical later observation publishes no new quote update. The
operation stays pending until the next trigger, such as a later quote change or the next Coco
Session's startup discovery, or until the app reconciles it with `ops.mint.refresh(id)`.

`await coco.waitForMintOperationProcessor()` resolves once no automatic claim is running or
collected for a batch. It resolves immediately when the processor is disabled. Disposal discards
collected claims and drains started ones, so a wait in progress also resolves.

With `batchMintQuotes` (default `true`), claims from quote updates are collected over one processing
turn (`processIntervalMs`) and, like the startup sweep, grouped into Batch Mint Operations per mint,
method and unit when the mint supports NUT-29 batch minting. See
[Coco config](./coco-config.md) for the fallback rules.

::: warning Payment waiters must handle batch completion
With automatic batching enabled, a successfully claimed quote may emit `batch-mint-op:finalized`
without any `mint-op:finalized` event. A waiter listening only to `mint-op:*` can hang even though
the proofs have been saved. Handle both event families by mint URL and quote ID, or set
`processors.mintOperationProcessor.batchMintQuotes: false` to retain standalone automatic claims.
See [Awaiting automatically claimed payments](./mint-operations.md#awaiting-automatically-claimed-payments)
for subscription, persisted-state reconciliation and cleanup guidance.
:::

## MintOperationWatcher

This module watches pending Mint Operations and Mint Quotes via WebSockets and polling, persists remote
observations, and emits canonical quote updates. It supports BOLT11, BOLT12 and onchain quotes. It does
not finalize operations itself.

## MeltQuoteWatcher

This module watches canonical pending melt quotes via WebSockets and polling, records remote quote
observations, and emits canonical `melt-quote:updated` events. It also keeps operation-owned quote
interest active for pending melt operations, including expired quotes, until settlement finalizes or
rolls back.

The Melt processor declares operation-owned observation interest synchronously. The watcher owns
asynchronous trust checks and subscription setup; registration means local acceptance, not readiness
or remote subscription acceptance. Initialization can therefore return while setup for those
operation-owned interests is still pending. Cached-evidence progression does not wait for setup.

Setup failures are logged with quote and operation context. There is no new retry loop: another
pending-operation declaration can retry failed or skipped setup. Existing quote events and parent
scans also retain their declaration paths. No automatic registration retry timer is added. Ordinary
network failure is different from local registration failure: subscription setup does not wait for
remote acceptance.

The processor withdraws operation interest immediately. The watcher finishes cleanup asynchronously
and keeps shared watches active for canonical quotes and other interested operations. Stopping the
watcher or revoking trust in a mint invalidates affected records before waiting for acquisition and
unsubscribe cleanup, including records already being retired. Old acquisitions and callbacks cannot
take ownership of replacement watches.

## MeltSettlementProcessor

The processor tracks a Melt Operation as soon as it enters pending and discovers existing pending
operations at startup by default. It checks settlement when interest starts, the canonical quote
changes, or a coordinating Mint Swap stops. Overlapping notifications for one operation request a
single follow-up check. If another command holds the operation lock, the check waits for release
and reads the latest stored operation and quote. Other failures need a later notification or an
explicit refresh.

Quote refresh can return while settlement is running. Use [operation refresh](./melt-operations.md#handling-pending-operations)
to wait for a check and its local changes. Session disposal stops admitting new checks and waits
for admitted checks, including those waiting for the operation lock.

The processor uses cached canonical settlement evidence without fetching fresh quote state to decide
eligibility. Waiting quotes and incomplete cached PAID change leave operations pending. Complete
matching PAID observations normalize omitted change to empty change at the observation boundary;
incomplete stored evidence must be enriched by a valid observation or explicit refresh. Settlement
still validates quote identity and proof ownership through the operation service and may fetch
metadata to unblind change. Before releasing inputs from UNPAID evidence, it confirms nonpayment
under the shared operation lock. This narrow safety check also applies to a Mint Swap source child
once its parent stops and releases it to ordinary processing; an active parent coordinates its child
instead. It does not add polling for pending or incomplete quotes.

`initializeExistingPendingOperationsOnStart: false` skips startup discovery while preserving listeners
for operations that become pending during this run, including later quote observations for them.
Operations already pending before the processor started are not tracked, so a quote observation does
not advance them; use an explicit operation check such as `coco.ops.melt.refresh()` instead.

## ProofStateWatcher

This module observes proofs belonging to pending Sends and submits SPENT evidence to the Send
operation service. The proof changes and any resulting Send completion commit atomically; the
watcher never writes proofs itself. Its startup scan uses local evidence to discover pending Sends,
including those whose proofs are already locally spent and supported legacy tokenless P2PK Sends
whose output proof rows were not retained. The transport observes through polling and WebSocket
notifications. Startup repair can complete a legacy Send locally when every matching, Send-owned
output is retained and spent. With missing rows, a proof observation, `ops.send.refresh(id)` or full
reconciliation must verify the whole allocation remotely. Coco never fabricates proofs or a token.

Unowned inflight proofs, including records whose referenced operations are missing or terminal,
are no longer automatically reconciled. This retires the old compatibility fallback. Restore's
unowned ready and pending proofs are unaffected; other operation types retain their own recovery.

`watchExistingInflightOnStart: false` skips startup subscription discovery, but does not disable
Operation Recovery. Live proof events and newly pending Sends remain observed while the watcher runs.

Send execution and proof updates can return while the watcher is still setting up subscriptions or
reconciling proofs. Even if the mint immediately reports SPENT, `send:pending` precedes
`send:finalized`. Subscribe before executing the Send to observe both events, or check its current
state with `coco.ops.send.get(operationId)`.

`await coco.dispose()` stops proof observation and discovery and waits for subscription acquisition
and cleanup, including subscriptions acquired during shutdown. The proof watcher lets already-started
notification processing and operation checks finish independently. Those calls may still update the
Wallet and publish events after disposal. A proof or Send completion listener can await disposal
without waiting on its own completion (ADR-0014).

Disposal is not a completion barrier for started proof updates or Send completion. Keep caller-owned
storage available while that work finishes. Other owners retain their own drain guarantees. Disposal
is neither process death nor a universal barrier against explicit commands.

The Mint and Melt quote watchers instead drain the work they own, including publishing quote events
from their notifications. Application listeners for `mint-quote:updated` and `melt-quote:updated`
can await `coco.dispose()`. [Event delivery](../starting/subscriptions.md#event-delivery) continues
without waiting for listener promises.

## Repairing foreground networking

Call `await coco.ensureSubscriptions()` after returning to the foreground. It replaces potentially
stale WebSockets and ensures polling continues, preserving current interests and owner settings.
Its promise covers local initiation only, so it is safe offline and does not promise catch-up or
operation completion. Existing polling requests may still commit canonical observations.

Repair does not restart watchers or processors, rerun startup discovery, or recover operations.
Use initialization configuration for owner selection, explicit operation recovery for reconciliation,
and `dispose()` for final shutdown. Foreground repair does not replace background suspension or
app-owned plugin synchronization and catch-up. See
[Subscriptions](../starting/subscriptions.md) for foreground examples and the networking migration.

## Fixed-owner migration

All six public pairs are removed: `enableMintOperationWatcher` / `disableMintOperationWatcher`,
`enableMeltQuoteWatcher` / `disableMeltQuoteWatcher`, `enableProofStateWatcher` /
`disableProofStateWatcher`, `enableMintOperationProcessor` / `disableMintOperationProcessor`,
`enableMeltSettlementProcessor` / `disableMeltSettlementProcessor`, and
`enableMintSwapOperationProcessor` / `disableMintSwapOperationProcessor`.

Move selection and options into `initializeCoco({ watchers, processors })`. Replace final-cleanup
calls to individual disables with `await coco.dispose()`. A different selection requires a new
Coco Session, including its normal startup recovery. There is no persistence migration.

Direct `new Manager(...)` construction and `initPlugins()` are removed with the manual activation
sequence. Start every Coco Session with `initializeCoco()` or `Manager.create()`.

`ensureSubscriptions()` never activates an omitted owner or performs a recovery sweep.

### Shared Mint Swap observation

Mint Swap parents declare interests in the existing Mint and Melt quote watchers. These use the same
synchronous local acceptance contract as ordinary operation interests; setup and failure diagnostics
belong to the watcher. Parent progression from cached evidence does not await subscription acquisition.
Final disposal withdraws parent interests and waits for required cleanup. Interest withdrawal also
happens as parents progress, preserving shared interests. Initialization may finish while
operation-owned acquisition is still pending. Selected watcher dependencies never change.

The processor starts with cached evidence and performs no additional startup polling pass.
Disabling it leaves interrupted swaps eligible for session repair. Both reconciliation modes
respect retry deadlines. `ops.mintSwap.refresh(id)` checks immediately. Source proof release
still requires fresh nonpayment confirmation under the shared child lock.

## Mint requeue removal

`requeuePaidMintQuotes()`, the `mint-op:requeue` event and the processor options
`initialEnqueueDelayMs`, `baseRetryDelayMs` and `maxRetries` are removed with the processor's
requeue queue. The automatic claims described for the
[MintOperationProcessor](#mintoperationprocessor) are unchanged, and `processIntervalMs` still sets
the batch-collection window.

Requeue could only act on payments the Wallet had already observed. Apps that called it on foreground
can drop the call and use `ensureSubscriptions()` to repair observation. To reconcile a known
payment immediately, call `ops.mint.refresh(id)` for the pending Mint Operation; it can contact the
mint. Remove the deleted options from configuration and any `mint-op:requeue` listeners from apps and
plugins. There is no persistence migration.
