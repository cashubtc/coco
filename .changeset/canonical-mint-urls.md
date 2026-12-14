---
'@cashu/coco-core': patch
'@cashu/coco-adapter-tests': patch
'@cashu/coco-sql-storage': patch
'@cashu/coco-sqlite': patch
'@cashu/coco-sqlite-bun': patch
'@cashu/coco-expo-sqlite': patch
'@cashu/coco-indexeddb': patch
---

Remove all trailing slashes from mint URLs in one pass while preserving slashes inside paths.
Wallet balance filters, subscriptions, quotes, and token and payment request APIs use canonical mint URLs.
SQL migration `047_canonical_mint_urls` and IndexedDB version 37 update stored mint identities
and references atomically, including encoded payment requests and local proof metadata.
Coco recognizes previously shared requests and redelivered payment messages with the old URL.
If distinct records would share a unique key, the upgrade rolls back
and requires manual resolution.

Custom adapters should migrate existing mint URLs with `normalizeMintUrl` and update embedded
references in the same transaction. Repository interfaces are unchanged.
