---
'@cashu/coco-core': major
---

Remove `historyService.getOperationIdFromHistoryEntry()` from the plugin service interface.
Move history lookups to the application. The application lookup `manager.history.getOperationIdForHistoryEntry()`
continues to support every history type, trim IDs, and return `null` for missing or blank IDs.
