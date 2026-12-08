---
'@cashu/coco-core': major
---

Remove `historyService.getOperationIdFromHistoryEntry()` from the plugin service interface.
Both applications and plugins use `history.getOperationIdForHistoryEntry()`, which
continues to support every history type, trim IDs, and return `null` for missing or blank IDs.
