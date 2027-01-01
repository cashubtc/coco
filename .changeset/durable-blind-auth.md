---
'@cashu/coco-core': patch
---

Persist each blind auth token's removal before sending a request. Preserve unused tokens across
restarts and refresh auth keys on refill. Authenticate CDK's parameterized mint quote checks
with the full request path. Existing session records remain compatible.
