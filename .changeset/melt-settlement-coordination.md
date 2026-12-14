---
'@cashu/coco-core': patch
---

Keep pending Melt settlement checks queued while a command holds the operation lock. Quote refresh can return before settlement finishes. Calling `ops.melt.refresh()` immediately afterward waits for competing settlement and checks the operation if it is still pending.
