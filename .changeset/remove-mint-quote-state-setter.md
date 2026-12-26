---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': major
'@cashu/coco-sql-storage': major
'@cashu/coco-indexeddb': major
'@cashu/coco-sqlite': major
'@cashu/coco-sqlite-bun': major
'@cashu/coco-expo-sqlite': major
---

Remove the deprecated `MintQuoteRepository.setMintQuoteState` method from Core and all supplied
storage adapters. Wallets can still import legacy BOLT11 quotes through `manager.quotes.mint.import`
and read the derived `state` field.

Custom adapters can delete the setter from their root and transaction-scoped repositories.
Use `upsertMintQuote` to persist a complete, resolved Mint Quote with `amountPaid`, `amountIssued`
and nullable `remoteUpdatedAt`. Derive BOLT11 `state` from the two amounts. Run
`runMintQuoteRepositoryContract` from `@cashu/coco-adapter-tests` to verify the adapter.
No schema or stored data migration is needed.
