---
'@cashu/coco-core': patch
'@cashu/coco-adapter-tests': minor
---

Memory repositories for Mint Quotes, Melt Quotes, legacy Mint Quotes, legacy history entries, and
Payment Request Receive operations and attempts now store and return detached copies. Mutating a
nested value passed to or read from them, such as a quote's `quoteData`, a Melt Quote's `change`
signatures, a legacy history entry's `metadata`, or a stored payload's proof `dleq`, no longer
changes the stored record without a repository write.

The `MintQuoteRepository` and `MeltQuoteRepository` conformance suites now assert this value
ownership, so a custom adapter that returns live stored objects from a read will fail them. Adapters
that hydrate fresh rows per read, including every bundled adapter, already satisfy the contract and
need no change. `@cashu/coco-core`'s README documents the policy under Repository value ownership.
