---
'@cashu/coco-core': major
---

Consume full BOLT11, BOLT12 and on-chain mint quote WebSocket notifications locally, including legacy BOLT11 states. Subscription callbacks now receive cashu-ts `Amount` values for all three methods over WebSocket and polling. Use `amount_paid.isZero()` or `amount_paid.toString()` when migrating BOLT12 and on-chain callbacks from numbers or decimal strings. Identical observations are deduplicated and a newer `updated_at` reaches subscribers.
