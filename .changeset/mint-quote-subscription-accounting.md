---
'@cashu/coco-core': major
---

Consume full BOLT11, BOLT12 and on-chain mint quote WebSocket notifications locally, including legacy BOLT11 states. Subscription callbacks now receive cashu-ts `Amount` values for all three methods over WebSocket and polling. Use `amount_paid.isZero()` or `amount_paid.toString()` when migrating BOLT12 and on-chain callbacks from numbers or decimal strings. Valid observations from both WebSocket and polling (including `updated_at`-only updates) are delivered directly to subscribers without transport-level deduplication; `QuoteLifecycle` and watchers handle idempotency against persisted state.
