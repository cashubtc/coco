---
'@cashu/coco-core': minor
'@cashu/coco-adapter-tests': minor
'@cashu/coco-sql-storage': minor
'@cashu/coco-sqlite': minor
'@cashu/coco-sqlite-bun': minor
'@cashu/coco-expo-sqlite': minor
'@cashu/coco-indexeddb': minor
---

Refresh mint metadata after a NUT-00 keyset rejection even within the five-minute cache
lifetime. Cached wallets are invalidated before refresh listeners run. New outputs use only
advertised active keysets. Historical keys remain available for Restore.

- A prepared Send, Receive or Melt with a confirmed retired output keyset rejects with
  `OutputKeysetInactiveError` and remains cancellable. One-shot `wallet.receive()` cancels it.
- A claimable standalone Mint can replace a failed plan after confirmed retirement or a
  definitive initial 12001–12003 rejection. An ambiguous submission retains its exact request,
  and allocated counters remain consumed. Completed BOLT11 quotes use Restore without another
  issuance attempt. Funded Mint Swaps retain their pending destination on retirement.

### Adapter migration

`KeysetRepository.addKeyset` and `updateKeyset` must replace the optional `Keyset.unlisted` flag,
including clearing it when absent. Both read methods must return it. An omitted active keyset
is stored with `active: false` and `unlisted: true` so its absence cannot be mistaken for
confirmed retirement. Verify this with `runKeysetRepositoryContract` in `@cashu/coco-adapter-tests`.

SQL migration `047_keyset_unlisted` adds a column defaulting to zero for existing rows in
sqlite3, sqlite-bun and expo-sqlite. IndexedDB stores the optional property without a version
change. Existing records gain the flag on refresh if their active keyset is omitted.
