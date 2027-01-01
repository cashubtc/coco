---
'@cashu/coco-core': patch
---

Recover an unsigned Send reclaim after its output keyset retires, keeping the original
counter positions consumed. Restore an accepted split Send even if storage omitted its Swap
witnesses. Replaying a v3 Swap still requires the original valid authorization.
