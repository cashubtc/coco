---
'@cashu/coco-core': minor
'@cashu/coco-adapter-tests': minor
'@cashu/coco-sql-storage': minor
'@cashu/coco-sqlite': minor
'@cashu/coco-sqlite-bun': minor
'@cashu/coco-expo-sqlite': minor
'@cashu/coco-indexeddb': minor
---

Record each reusable Mint Operation's starting issued amount and ordered outputs. Refresh reusable quotes before reserving a v3 draw. An initial signature rejection (`20008`) releases the reservation and allows a new operation. After a lost response, a rejected replay keeps the original reservation until recovery establishes the outcome. Legacy draws can still share a quote balance and retry their original outputs after a sibling issues. Public admission of v3 keysets remains disabled.

### Adapter migration notes

- `MintOperationRepository` must preserve the optional `startingAmountIssued?: Amount` field on `executing`, `finalized` and `failed` Mint Operations in every create, update and read. Store the field in the same Wallet transaction that changes a BOLT12 or on-chain operation from `pending` to `executing`. Preserve it through settlement.
- Persist a defined amount as a decimal string, including `'0'` for zero. Read missing or null values as `undefined`. Leave existing rows unchanged. BOLT11, `init` and `pending` operations omit the field.
- Shared SQL migration `048_mint_operation_starting_amount_issued` adds a nullable `startingAmountIssued TEXT` column to `coco_cashu_mint_operations`. IndexedDB version 38 adds the optional unindexed field to the same store. Custom adapters should make an equivalent additive migration and run `runMintOperationRepositoryContract` from `@cashu/coco-adapter-tests`.
