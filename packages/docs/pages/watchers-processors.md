# Watchers and Processors

`initializeCoco()` selects all Background Watchers and Background Processors by default.
Selection **and options are fixed for the lifetime of that Coco Session**. Set `disabled: true`
to omit an owner for the entire session. There are no runtime enable/disable controls.

The initializer still runs one-time Send, Melt, payment-request Receive (including pending Receive),
and Mint/Batch Mint Operation Recovery, even when every owner is disabled. Mint Swap automatic
recovery retains its separate `mintSwapOperationProcessor.disabled` selection. Disabled owners do
not promise initialization without mint requests or operation advancement. Explicit operations and
recovery APIs remain available.

Watchers observe the mint and persist canonical evidence before notifying processors. Processors
reassess persisted evidence at startup and on runtime events; event payloads do not override current
Wallet state. Mint and Melt watchers and processors can be selected independently at initialization. With a processor
enabled and its watcher disabled, cached evidence or an explicit quote refresh can drive advancement.
With only the watcher enabled, observations update quotes without automatically advancing operations.
With both disabled, explicit operation APIs such as `refresh()` and `checkPayment()` remain available.
Startup recovery sweeps still run independently of these switches and can advance pending operations.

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

## MintOperationProcessor

With automatic claiming enabled, the processor checks stored quotes and pending
operations at startup. It checks again on quote updates, preparation and settlement.
For each quote, it resumes an eligible pending request, waits for an executing request
or claims available value on a free quote. Only free quotes can enter a new batch.

Before choosing how much to claim from a free BOLT12 or on-chain quote, Coco requires
accounting verified less than 30 seconds ago in this Coco Session. A valid creation
response or HTTP check counts, including an unchanged reply for one member of a
NUT-29 poll. A WebSocket update can renew verification when paid or issued value
increases. Because notifications can arrive late, a new session or a quote released
by settlement or archive recovery needs HTTP verification first.

The processor groups free, funded quotes before checking reusable balances. If any
member needs verification, one NUT-29 check covers the entire group. A failed or
incomplete check defers that group without retrying its members individually.
Other groups can still proceed. A later quote update or startup can trigger another attempt.
An unchanged reply alone creates no quote update event.

After a standalone or batch operation finalizes or fails, the processor checks every
released quote. For example, if 4 more sats arrive while a 10-sat draw is in flight,
it can claim the remaining 4 as soon as the first draw finalizes. After a definitive
keyset rejection, it attempts one eligible replacement with unchanged payment and
keyset evidence. A failed automatic batch can trigger one standalone attempt per
eligible member. An ambiguous outcome keeps the reservation through recovery.

`autoClaimMintQuotes: false` suppresses automatic claims, as does disabling the processor.
Startup recovery of existing operations still runs. For manual reconciliation, call
`ops.mint.refresh(id)`. An identical quote observation emits no update, so after a
transient error a pending operation may need an explicit refresh, a later quote change
or the next session's startup recovery.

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
whose output proof rows were not retained. Operation Recovery owns the startup mint checks; discovery
installs subscriptions without waiting for or repeating those requests. The subscription transport
continues to observe through polling and WebSocket notifications. Legacy completion still requires
remote verification of the complete output allocation, through recovery or a new proof observation,
and the original input metadata; it does not fabricate proofs or a token.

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

Normal parent scans use cached evidence. Startup prefers sufficient cached evidence but currently
retains bounded recovery for unresolved observations and already-authorized destination accounting.
Explicit refresh/recovery remains available, and source proof release still requires fresh nonpayment confirmation under the shared child lock.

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
