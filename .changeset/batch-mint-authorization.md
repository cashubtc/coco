---
'@cashu/coco-core': minor
'@cashu/coco-adapter-tests': minor
'@cashu/coco-sql-storage': minor
'@cashu/coco-sqlite': minor
'@cashu/coco-sqlite-bun': minor
'@cashu/coco-expo-sqlite': minor
'@cashu/coco-indexeddb': minor
---

Bind each v3 Batch Mint Member to its starting issued amount and draw in the ordered NUT-29 request. Recovery signs the saved terms again. A stale signature rejection on replay keeps the batch executing and all quotes reserved. Public v3 keyset admission remains disabled.

### Adapter migration notes

`BatchMintOperationRepository` must preserve the optional `BatchMintMember.startingAmountIssued` as an immutable `Amount` across creation, reads and settlement. Write it with the members in the admission transaction. Encode defined values as decimal strings, including `'0'`. Leave legacy rows unchanged and read null or missing values as absent.

Shared SQL migration `050_batch_mint_member_starting_amount_issued` adds a nullable `startingAmountIssued TEXT` column to `coco_cashu_batch_mint_members`. IndexedDB version 40 adds an optional unindexed field to the same store. Custom adapters should make an equivalent additive change and run `runBatchMintPersistenceContract` from `@cashu/coco-adapter-tests`.
