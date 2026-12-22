---
'@cashu/coco-core': minor
'@cashu/coco-adapter-tests': minor
'@cashu/coco-sql-storage': minor
'@cashu/coco-sqlite': minor
'@cashu/coco-sqlite-bun': minor
'@cashu/coco-expo-sqlite': minor
'@cashu/coco-indexeddb': minor
---

Preserve Cashu v3 spending authority across output allocation, proof storage and recovery.
Restore rejects conflicting spending data and cannot promote an unverified bearer proof.
Cashu v3 keyset admission remains disabled.

### Adapter migration

- Keep the `ProofRepository` interface unchanged. Persist the complete optional
  `CoreProof.spend_info` in `saveProofs`, hydrate it on every read and preserve it across
  state and ownership changes. SQLite migration `047_proof_spend_info` adds nullable
  `spendInfoJson TEXT`. IndexedDB version 37 adds optional `spendInfoJson`. Custom adapters
  need equivalent storage. Legacy rows need no backfill. Writers that predate this change can
  discard spending keys if used on a store containing v3 value.
- Preserve `SerializedOutput.spendInfo` in Mint, Batch Mint, Send (including reclaim), Melt
  (change and swap) and Receive plans. Older plans without it remain readable. Protect these
  fields as private key material.
- Run `runProofRepositoryContract` from the matching `@cashu/coco-adapter-tests` release.
  Supply a factory with `reopen()` for persistent stores to test signing after restart in
  addition to lossless round trips and rollback.
