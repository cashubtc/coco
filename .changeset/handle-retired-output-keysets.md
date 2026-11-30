---
'@cashu/coco-core': patch
---

When a mint retires a saved output keyset before submission, executing a prepared swap Send,
Receive or Melt cancels the operation and raises `OutputKeysetInactiveError`. Any reserved inputs
become available again, and the caller can prepare a new operation.

A pending standalone Mint Operation can claim the same quote by allocating replacement outputs on
an active keyset. Previously allocated Output Counter positions stay consumed. Once submission has
been authorized, recovery uses the exact outputs committed for that request.
