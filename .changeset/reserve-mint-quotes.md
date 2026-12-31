---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': minor
'@cashu/coco-sql-storage': minor
'@cashu/coco-sqlite': minor
'@cashu/coco-sqlite-bun': minor
'@cashu/coco-expo-sqlite': minor
'@cashu/coco-indexeddb': minor
---

Reserve each Mint Quote for one operation from preparation through settlement. BOLT12 and on-chain draws now require sufficient confirmed balance at preparation. BOLT11 still supports preparing the invoice amount before payment. An executing batch holds every member, including partial draws.

**Application migration**

- Finish a draw before preparing the next. Handle `MintAdmissionError.reason` by waiting for funding (`insufficient_balance`) or resuming existing work (`quote_busy`). Check both `ops.mint.listByQuote` and `ops.mint.batch.listByQuote`.
- A batch that fails before its first dispatch releases all members. A failed replay can still follow successful issuance. In particular, a standalone replay rejected as expired now remains executing until recovery can establish the outcome.
- Automatic claiming checks released quotes for remaining value after settlement, including recovery. Set `processors.mintOperationProcessor.autoClaimMintQuotes: false` to choose every amount. Startup recovery of saved requests still runs.
- Close older writers before upgrading core and storage together. An uncontested request keeps its ID and outputs. Legacy pending reusable draws enter executing recovery because they may have reached the mint.
- Conflicting requests disappear from operations and history. The upgrade archives their output sets, keeping batches whole and preserving pinned Mint Swap children. Startup checks the archive at trusted mints before automatic claiming. Coco imports complete unspent proofs once and deletes successful entries, including empty responses. Late signatures after an empty response may require Wallet Restore. Partial or unavailable results are retried on another startup. Fresh draws can claim the remaining balance.

**Adapter migration notes**

- Active operations reserve their quotes. The Mint Quote schema and `MintQuoteRepository` stay unchanged. Ensure `withTransaction` serializes competing admissions or raises `RepositoryTransactionConflictError` even when two writers read a free quote and insert different standalone or batch rows.
- SQL migration 049 and IndexedDB version 39 add the Restore archive. Use `migrateLegacyMintRequests` from `@cashu/coco-core/adapter` inside the schema upgrade. Keep allocated counters unchanged. Index archive entries by original operation ID.
- Implement `MintOperationRepository.listArchivedOutputs()` and `deleteArchivedOutputs(id)`. Delete conditionally and return whether the entry existed. Proof import and deletion must commit or roll back together.
- Run `runRepositoryTransactionContract` from `@cashu/coco-adapter-tests` with `createSharedRepositories` to check competing admissions across repository roots.
