---
'@cashu/coco-core': patch
---

Recover an interrupted Send or reclaim with `ops.send.refresh(id)` and a single Batch Mint with
`ops.mint.batch.refresh(id)`. Send recovery can now finalize older tokenless P2PK Sends locally
when the Wallet retains all their allocated outputs as spent proofs.
