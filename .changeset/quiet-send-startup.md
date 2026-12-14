---
'@cashu/coco-core': patch
---

Keep Send proof subscriptions independent of startup recovery. Proof watcher discovery uses local
evidence, so a slow legacy P2PK check cannot delay observation of other Sends. When any allocated
output is missing locally, legacy completion still verifies the full allocation with the mint.
