---
'@cashu/coco-core': patch
---

Verify mint signing points and keyset commitments before choosing outputs. Coco now ranks
only active keysets that match the operation and unit, and rechecks the saved request before
its first submission. Public Cashu v3 support remains disabled.
