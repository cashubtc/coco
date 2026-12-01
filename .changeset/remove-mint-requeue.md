---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': major
---

Remove explicit Mint Operation requeue. `Manager.requeuePaidMintQuotes()`, the `mint-op:requeue`
event and the Mint Operation Processor's requeue queue are gone, along with the processor options
`initialEnqueueDelayMs`, `baseRetryDelayMs` and `maxRetries`. Automatic claims from startup
discovery, quote updates and newly pending Mint Operations are unchanged, including batching;
`processIntervalMs` still sets the batch-collection window and `waitForMintOperationProcessor()`
still waits for outstanding automatic claims.

Apps that requeued on foreground can drop the call and use `ensureSubscriptions()` to repair
observation. To reconcile a known payment immediately, call `ops.mint.refresh(id)`, which can contact
the mint. Remove the deleted options from configuration and any `mint-op:requeue` listeners. If an
automatic claim fails before its Mint Operation enters execution, the operation stays pending until
a later processing trigger or explicit reconciliation. No persistence migration is needed.
The shared integration suite now covers explicit `ops.mint.refresh(id)` completion with the
processor disabled in place of the retired requeue test.
