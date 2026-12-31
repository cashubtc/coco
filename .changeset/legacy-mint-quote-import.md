---
'@cashu/coco-core': major
'@cashu/coco-sql-storage': major
'@cashu/coco-sqlite': major
'@cashu/coco-sqlite-bun': major
'@cashu/coco-expo-sqlite': major
'@cashu/coco-indexeddb': major
---

Remove `Manager.reconcileLegacyMintQuotes()` and the startup import of standalone BOLT11 quotes
written by `coco-cashu-core` before `1.1.2-rc.49`. If a wallet still has outstanding quotes only
in `coco_cashu_mint_quotes`, open it with Coco v2 and resolve them before upgrading to v3.
Canonical Mint Quotes and Mint Operation recovery are unchanged.

Custom adapter authors should remove `legacyMintQuoteRepository` from `Repositories` and
`RepositoryTransactionScope` and keep `mintQuoteRepository`. Core no longer exports
`LegacyMintQuoteRepository` from `@cashu/coco-core/adapter`. The memory, IndexedDB and SQLite
implementations have been removed, including the `IdbLegacyMintQuoteRepository` and
`SqliteLegacyMintQuoteRepository` exports. No schema migration is required. The supplied
adapters leave the old rows in place.
