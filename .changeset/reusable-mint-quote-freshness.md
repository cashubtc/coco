---
'@cashu/coco-core': minor
'@cashu/coco-adapter-tests': minor
'@cashu/coco-sql-storage': minor
'@cashu/coco-sqlite': minor
'@cashu/coco-sqlite-bun': minor
'@cashu/coco-expo-sqlite': minor
'@cashu/coco-indexeddb': minor
---

Track when a reusable BOLT12 or onchain Mint Quote needs a new check after local issuance.
Finalizing a Mint or Batch Mint Operation records an opaque `MintQuote.staleAccountingToken`
alongside the proofs and preserves the mint's reported counters. An accepted check started
after the latest finalization clears the marker. Existing claim behavior is unchanged and
public Cashu v3 keyset admission remains disabled.

### Adapter migration

- Keep the `MintQuoteRepository` interface unchanged. In `upsertMintQuote`, persist or replace
  the optional token and clear it when omitted. Round-trip it through `getMintQuote`,
  `getMintQuoteById` and `getPendingMintQuotes`. Omit the field for fresh and BOLT11 quotes.
- SQLite migration `048_mint_quote_stale_accounting` adds nullable `staleAccountingToken TEXT`
  to `coco_cashu_canonical_mint_quotes`. IndexedDB version 38 adds an optional unindexed
  field. Custom adapters need equivalent storage. Existing rows start fresh and need no backfill.
- Run `runMintQuoteRepositoryContract` from the matching `@cashu/coco-adapter-tests` release.
  Supply a factory with `reopen()` for persistent stores to test marking and clearing across restarts.
