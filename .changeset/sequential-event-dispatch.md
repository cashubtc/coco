---
'@cashu/coco-core': patch
---

Remove the unused internal EventBus parallel mode and concurrency option. Core continues to await internal listeners sequentially in registration order, preserving listener error handling and per-emit overrides.
