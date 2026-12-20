---
'@cashu/coco-core': major
---

Simplify subscription transport architecture by replacing `RealTimeTransport`, `HybridTransport`, `WsConnectionManager`, and `PollingTransport` with single-mint `MintWsClient` and `MintPoller` collaborators coordinated by `SubscriptionManager`.

Breaking / behavioral changes:

- Remove internal transport abstractions (`RealTimeTransport`, `HybridTransport`, `WsConnectionManager`, `PollingTransport`) and `SubscriptionManager.addCallback()` / `removeCallback()` / `forMintQuoteWatcher()`.
- Change `SubscriptionManager` constructor to accept `{ mintAdapter, wsFactory?, mintQuoteBatchCapabilities?, logger?, options? }` instead of `(wsFactoryOrManager, mintAdapter, ...)`.
- Add `SubscriptionManager.subscribeBatch()` for filter-level retirement (`removeFilter()`), replacing the watcher-only mutable-set side-channel and enabling `ProofStateWatcherService` to retire spent proofs from partial batches.
- Normalize mint URLs consistently across all `SubscriptionManager` entry points (`subscribe`, `subscribeBatch`, `unsubscribe`, `closeMint`) and reject unsupported `SubscriptionKind` values with an error instead of emitting a synthetic JSON-RPC error frame.
- Remove transport-level observation deduplication from `SubscriptionManager` so every valid WebSocket notification and poll snapshot is delivered to subscribers; `QuoteLifecycle` and the watchers own idempotency and change detection against persisted state.
- Permanently close `SubscriptionManager` on `Manager.dispose()` so subsequent `subscribe()` / `subscribeBatch()` calls reject rather than reopening sockets or pollers.
- Close idle per-mint transport channels (socket and poller) once the mint's last subscription unsubscribes and any in-flight poll completes.
- Clamp armed slow-polling deadlines to `fastPollingIntervalMs` on live WebSocket close/error so fallback polling activates promptly.
- Fix an unbounded `unsubscribedByMint` memory leak in polling, retry failed single-quote mint polls at the configured interval, and fix JSON-RPC `id` correlation in hybrid mode.
- Move polling from `QuoteLifecycle` to `MintQuoteBatchPoller`. Subscription callbacks receive only the observation payload. The Mint Operation Watcher records each polled or WebSocket quote before publishing `mint-quote:updated`. Conflicts with stored quote identity and invalid issuance accounting leave NUT-29 batching enabled.
- Skip retired quote filters when a subscription changes during polling capability discovery.
- Deliver frozen mint quote snapshots to `subscribe()` and `subscribeBatch()` callbacks. Copy a snapshot before editing it. Both transports normalize units and derive BOLT11 state from the paid and issued counters.
