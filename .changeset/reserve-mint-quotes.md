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
- Close older writers before upgrading core and storage together. An uncontested request keeps its ID and outputs. Old unreserved pending reusable draws enter executing recovery because they may have reached the mint.
- Conflicting requests disappear from operations and history. The upgrade archives their output sets, keeping batches whole and preserving pinned Mint Swap children. Startup checks the archive at trusted mints before automatic claiming. Coco imports complete unspent proofs once and deletes successful entries, including empty responses. Late signatures after an empty response may require Wallet Restore. Partial or unavailable results are retried on another startup. Fresh draws can claim the remaining balance.

**Adapter migration notes**

- Implement `getMintQuoteReservation(ref)`, `reserveMintQuote(ref, operationId)` and `releaseMintQuote(ref, operationId)` on root and transaction-scoped `MintQuoteRepository` instances. Acquire only an empty reservation and release only the matching ID. Check the normalized mint URL, method and quote ID atomically. Preserve the private ID on every observation and exclude it from public quotes.
- SQL migrations 048 and 049 and IndexedDB versions 38 and 39 add nullable `usedByOperationId` and the Restore archive. Use `migrateMintQuoteReservations` from `@cashu/coco-core/adapter` inside the schema upgrade. Keep allocated counters unchanged. Index archive entries by original operation ID.
- Implement `MintOperationRepository.listArchivedOutputs()` and `deleteArchivedOutputs(id)`. Delete conditionally and return whether the entry existed. Proof import and deletion must commit or roll back together.
- Run `runMintQuoteRepositoryContract` from `@cashu/coco-adapter-tests` with `createSharedRepositories` to check exclusion across repository roots, matching release, observation handling and rollback.
