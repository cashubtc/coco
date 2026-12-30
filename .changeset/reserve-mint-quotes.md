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
- Close older writers before upgrading core and storage together. Old pending requests may have reached the mint. Recovery preserves their IDs and outputs, checks for saved or restorable proofs, and processes outstanding requests one at a time. An underfunded or ambiguous request can block the quote until resolved.

**Adapter migration notes**

- Implement `getMintQuoteReservation(ref)`, `reserveMintQuote(ref, operationId)` and `releaseMintQuote(ref, operationId)` on root and transaction-scoped `MintQuoteRepository` instances. Acquire only an empty reservation and release only the matching ID. Check the normalized mint URL, method and quote ID atomically. Preserve the private ID on every observation and exclude it from public quotes.
- SQL migration `048_mint_quote_reservations` and IndexedDB version 38 add nullable `usedByOperationId`. A batch can own several rows. Backfill only uncontested executing requests with all members present. Leave old pending and overlapping requests unassigned for recovery. Preserve all plans and allocated counters. Custom adapters can use `backfillMintQuoteReservations` from `@cashu/coco-core/adapter` inside the schema upgrade.
- Run `runMintQuoteRepositoryContract` from `@cashu/coco-adapter-tests` with `createSharedRepositories` to check exclusion across repository roots, matching release, observation handling and rollback.
