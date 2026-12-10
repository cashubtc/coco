---
'@cashu/coco-core': patch
---

Send a NUT-18 `PaymentRequestPayload` (including `id` when present on the request) and strip non-wire top-level proof fields in HTTP POST payment request deliveries instead of posting a raw `Token` object.
