---
'@cashu/coco-core': major
---

Move proof observation and completion decisions into Send, preserving atomic proof updates and Send completion. Keep watcher lifecycle and supported legacy tokenless P2PK Send recovery.

Retire automatic reconciliation of unowned inflight proofs, including records referencing missing or terminal operations. Those historical records remain unchanged. Restore's unowned ready and pending proofs are unaffected. No persistence migration is required.

Coco applies trusted mint observations to the owning Send. Migrate plugins that used
`recordProofSpent(operationId, secret)` to observe the result through `events`. Applications
can refresh a pending Send through `manager.ops.send.refresh(operationId)`.
