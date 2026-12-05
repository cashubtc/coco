---
'@cashu/coco-core': patch
---

Include the NUT-18 `PaymentRequestPayload` fields (including `id` when present and a required `unit`) in HTTP POST payment request deliveries instead of posting a raw `Token` object.
