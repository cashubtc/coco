---
'@cashu/coco-core': minor
---

Refresh mint metadata after a NUT-00 keyset rejection even within the five-minute cache
lifetime. Invalidate cached Wallet Instances before refresh listeners run. Mark omitted
keysets inactive and retain their keys for Restore. An advertised keyset that fails
verification keeps its last verified status.

- A prepared Send, Receive or Melt that needs an inactive output keyset rejects with
  `OutputKeysetInactiveError` and remains cancellable. One-shot `wallet.receive()` cancels it.
- A claimable standalone Mint can replace a never-submitted plan on an inactive keyset or a
  plan rejected on first submission with 12001–12003. Allocated counters remain consumed.
  Ambiguous submissions and funded Mint Swaps retain their original outputs. Completed
  BOLT11 quotes use Restore without another issuance attempt.
