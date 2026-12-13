---
'@cashu/coco-core': patch
---

Let Mint and Melt quote commands and later event listeners proceed while background watchers set up or release subscriptions. Session disposal still waits for watcher cleanup.
