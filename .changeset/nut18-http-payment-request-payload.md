---
'@cashu/coco-core': patch
---

Send a NUT-18 `PaymentRequestPayload` (including `id` when present on the request) in HTTP POST payment request deliveries instead of posting a raw `Token` object.
