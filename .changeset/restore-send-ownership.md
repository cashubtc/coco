---
'@cashu/coco-core': patch
---

Wallet Restore now prevents double counting a Send's outputs while its inputs are still reserved.
After a lost mint response, Send recovery settles the inputs and makes only the change available.
The pending token stays out of the balance even when Restore runs first.

This change does not repair stores where an earlier Restore already credited those outputs
without recording the Send as their owner.
