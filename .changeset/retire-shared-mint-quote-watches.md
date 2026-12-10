---
'@cashu/coco-core': patch
---

Stop polling retired mint quotes and omit them when reconnecting a shared WebSocket subscription. Other quotes in the same batch continue receiving payment updates.
