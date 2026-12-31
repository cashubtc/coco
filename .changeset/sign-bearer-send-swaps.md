---
'@cashu/coco-core': minor
'@cashu/coco-adapter-tests': minor
---

Preserve transferable bearer keys in exact and split Cashu v3 Sends. Sign Send and reclaim
Swaps after Output Allocation and reuse the committed witnesses during recovery. Public v3
keyset admission remains disabled.

The `SendOperationRepository` methods are unchanged. Adapters storing Send plans as JSON
need no migration or backfill. Custom adapters that select individual fields must round-trip
the optional `authorization` in both `outputData` and `reclaimData.outputData` before using v3.
Check this with `runSendOperationRepositoryContract`.
