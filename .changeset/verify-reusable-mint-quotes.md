---
'@cashu/coco-core': patch
---

Check BOLT12 and on-chain Mint Quote balances before reserving a new draw. Coco can reuse verified accounting for less than 30 seconds in the same session. After restart, settlement or archive recovery, the mint must confirm the balance again. If a required check fails, manual preparation rejects and automatic claiming defers that quote without reserving it or allocating outputs.
