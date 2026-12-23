---
'@cashu/coco-core': minor
---

Lock new BOLT11 mint quotes to fresh, persisted Wallet keys by default when the
mint advertises NUT-20. Pass `locked: false` to opt out or `locked: true` to
require support. Existing unlocked quotes remain redeemable. No adapter or
storage migration is required.
