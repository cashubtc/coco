---
'@cashu/coco-core': patch
---

Handle mint keyset rotations cleanly without waiting for the 5-minute metadata cache TTL:

- **Cache coherency and stale invalidation:** `WalletService` now stays synchronously coherent with
  `MintService` whenever stored mint metadata commits or is invalidated, before `mint:updated`
  listeners run. Any NUT-00 12000–12999 keyset rejection from a mint marks that mint's metadata
  stale so the very next operation refreshes metadata immediately (even within the same second),
  without running extra network requests or event listeners inside locked error paths.
- **Prepared Send, Receive and Melt:** Initial execution checks saved output keysets before
  marking an operation `executing`. When stored metadata marks an output keyset inactive,
  `ops.{send,receive,melt}.execute()` rejects with `OutputKeysetInactiveError` while leaving the
  operation `prepared` and cancellable. One-shot `send()` and `receive()` helpers cancel the
  prepared operation automatically before rethrowing.
- **Standalone Mint operations:** A pending standalone Mint whose output keyset is confirmed
  inactive—or whose initial submission receives a definitive keyset rejection (NUT-00
  12001–12003)—transitions to `failed`, releasing the quote so `prepare` or `claimMintQuote` can
  claim it on an active keyset. Already-issued (`complete`) quotes remain recoverable via Restore,
  previously allocated Output Counter positions stay consumed (ADR-0019), and ambiguous executing
  operations retain their exact committed request.
