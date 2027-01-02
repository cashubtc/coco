---
'@cashu/coco-core': patch
---

Check all BOLT12 or on-chain Batch Mint members in one NUT-29 request whenever any
member needs verification. Explicit and automatic batches skip the check while all
members are fresh. A failed check rejects the explicit request or defers the automatic
group without retrying its members individually.
