---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': patch
---

Claim paid value with `ops.mint.execute({ quote, amount? })`. Fresh standalone claims, including
automatic claims, start in `executing` with their outputs and reservation committed together.
BOLT11 requires the full amount. BOLT12 and on-chain quotes support partial claims.

Apps and plugins that observe fresh automatic standalone claims should listen for
`mint-op:executing` instead of `mint-op:pending`. Wait for `mint-op:finalized` to confirm credit.

Each call requests a new claim. Save the returned ID and use `refresh(id)` or `finalize(id)` to
recover. If the result was lost, inspect `ops.mint.listByQuote({ mintUrl, quoteId })` before
claiming again. Post-admission storage errors carry the ID in `MintOperationPersistenceError.operationId`.
