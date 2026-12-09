---
'@cashu/coco-core': major
---

Simplify subscription transport architecture by replacing `RealTimeTransport`, `HybridTransport`, `WsConnectionManager`, and `PollingTransport` with single-mint `MintWsClient` and `MintPoller` collaborators coordinated by `SubscriptionManager`.

Breaking / behavioral changes:

- Remove internal transport abstractions (`RealTimeTransport`, `HybridTransport`, `WsConnectionManager`, `PollingTransport`) and `SubscriptionManager.addCallback()` / `removeCallback()` / `forMintQuoteWatcher()`.
- Change `SubscriptionManager` constructor to accept `{ mintAdapter, wsFactory?, mintQuotePolling?, logger?, options? }` instead of `(wsFactoryOrManager, mintAdapter, ...)`.
- Add `SubscriptionManager.subscribeBatch()` for filter-level retirement (`removeFilter()`), replacing the watcher-only mutable-set side-channel and enabling `ProofStateWatcherService` to retire spent proofs from partial batches.
- Normalize mint URLs consistently across all `SubscriptionManager` entry points (`subscribe`, `subscribeBatch`, `unsubscribe`, `closeMint`) and reject unsupported `SubscriptionKind` values synchronously.
- Deduplicate melt quote and proof state observations uniformly in both hybrid and polling-only modes, and include `payment_preimage` and `change` in melt quote deduplication signatures so late `PAID` change updates are not suppressed.
- Close idle per-mint transport channels (socket and poller) once the mint's last subscription unsubscribes and any in-flight poll completes.
- Clamp armed slow-polling deadlines to `fastPollingIntervalMs` on live WebSocket close/error so fallback polling activates promptly.
- Fix an unbounded `unsubscribedByMint` memory leak in polling, fix single-quote mint polling retry on error, fix JSON-RPC `id` correlation in hybrid mode, and avoid double-persisting mint quotes already persisted by `QuoteLifecycle.checkMintQuotesForPolling()`.
