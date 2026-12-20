---
'@cashu/coco-core': patch
---

Send and proof updates now return without waiting for the proof watcher to set up subscriptions or reconcile spent proofs. The watcher handles immediate and overlapping SPENT notifications and releases obsolete subscriptions.
