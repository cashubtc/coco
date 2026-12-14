---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': major
---

Startup now repairs interrupted operations without routinely polling pending Sends, Melts or Mint
Quotes. Manually driven apps should call `await manager.reconcile()` for full catch-up, including
pending Mint Operations and due Mint Swaps. Interrupted Mint Swaps remain eligible for startup
repair even with `mintSwapOperationProcessor.disabled: true`.

Replace `manager.recoverPendingMintOperations()` and `manager.recoverPendingPaymentRequestReceiveAttempts()`
with `manager.reconcile({ mode: 'repair' })` for session repair or use the existing family recovery
APIs for narrower sweeps. Keep `ensureSubscriptions()` for foreground networking. No persistence
migration is required. The shared integration suite now exercises explicit catch-up on restart.
