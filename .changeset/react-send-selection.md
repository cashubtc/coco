---
'@cashu/coco-react': major
---

Migrate `useSendOperation` to `operation`, `pending`, first-read `isLoading` and `readError`.
Replace `currentOperation` with `operation` and use the token returned by `execute({ memo })`
or the pending Send's persisted token instead of `executeResult`. Catch command rejections
at the call site. A failed reread preserves the command outcome and any cached record.
Move list queries to `manager.ops.send.listPrepared()` and `manager.ops.send.listInFlight()`.

Changing the argument's ID selects another Send. After sharing a pending token, you can
prepare again. Resolve a prepared or unread selection first or explicitly call `reset()`.
Reset leaves reservations intact and the hook stays busy until its command settles.
Receive, Mint and Melt retain their existing hook contracts.
