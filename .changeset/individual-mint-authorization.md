---
'@cashu/coco-core': minor
'@cashu/coco-adapter-tests': minor
'@cashu/coco-sql-storage': minor
'@cashu/coco-sqlite': minor
'@cashu/coco-sqlite-bun': minor
'@cashu/coco-expo-sqlite': minor
'@cashu/coco-indexeddb': minor
---

Require a Wallet-owned BOLT11 lock for v3 outputs even when the mint omits NUT-20. An explicit opt-out requires eligible legacy outputs before payment. Public admission of v3 keysets remains disabled.

For individual BOLT12 and on-chain v3 draws, bind the amount and ordered outputs to the starting issued amount. An initial signature rejection (`20008`) fails the operation and releases the quote for a new draw. A rejected replay keeps the reservation until recovery establishes the outcome. A missing or changed signing position permits Restore only.

### Adapter migration notes

- `MintOperationRepository` must preserve the optional `startingAmountIssued?: Amount` field on `executing`, `finalized` and `failed` Mint Operations in every create, update and read. Store the field in the same Wallet transaction that changes a BOLT12 or on-chain v3 operation from `pending` to `executing`. Preserve it through settlement.
- Persist a defined amount as a decimal string, including `'0'` for zero. Read missing or null values as `undefined`. Leave existing rows unchanged. Legacy draws, BOLT11, `init` and `pending` operations omit the field.
- Shared SQL migration `048_mint_operation_starting_amount_issued` adds a nullable `startingAmountIssued TEXT` column to `coco_cashu_mint_operations`. IndexedDB version 38 adds the optional unindexed field to the same store. Custom adapters should make an equivalent additive migration and run `runMintOperationRepositoryContract` from `@cashu/coco-adapter-tests`.
