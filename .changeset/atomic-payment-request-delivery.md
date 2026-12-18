---
'@cashu/coco-core': patch
'@cashu/coco-adapter-tests': patch
---

Accept incoming payment request deliveries atomically across wallet sessions. When a transport starts ingestion on the session that created the request and activation then fails, an accepted payment can still settle.

Snapshot proof metadata for recovery and return settled deliveries without locking the active request. A competing single-use payment reports a retryable busy error and can be redelivered if the first claim fails.
