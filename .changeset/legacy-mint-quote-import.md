---
'@cashu/coco-core': major
---

Startup now imports legacy BOLT11 quotes only when the canonical quote is missing.
Import no longer prepares Mint Operations or allocates outputs. Set
`processors.mintOperationProcessor.autoClaimMintQuotes` to `false` to claim imported quotes manually.
