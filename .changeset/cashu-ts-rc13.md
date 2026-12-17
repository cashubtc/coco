---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': major
'@cashu/coco-sql-storage': major
'@cashu/coco-sqlite': major
'@cashu/coco-sqlite-bun': major
'@cashu/coco-expo-sqlite': major
'@cashu/coco-indexeddb': major
---

Upgrade `@cashu/cashu-ts` to `5.0.0-rc.15`, pinned exactly in `@cashu/coco-core` and in the
`@cashu/cashu-ts` peer dependency of every adapter package. v3 (`02`-prefix) keysets stay closed:
Coco never holds, selects or stores proofs on them, including after a mint rejects a keyset.
Mint, melt, send, receive, payment requests, Restore and Sweep behave as before on pre-v3 mints,
except as listed below. No repository contract changes and no persistence migration is needed;
storage adapters keep working unchanged.

`@cashu/coco-adapter-tests` now requires `fake-bolt11` `^0.1.1`, which writes the canonical invoice
cashu-ts compares a melt quote's `request` against.

Changes from Coco:

- A payment request locked only with `nutroot` is refused with a `PaymentRequestError` by
  `paymentRequests.parse()` and `prepare()` instead of being paid with unlocked proofs. A request
  with both a NUT-10 and a `nutroot` lock is paid through its NUT-10 lock, as before.
- A payment request with `supportedMethods` (`sm`) remains inspectable via `paymentRequests.parse()`
  with `payableMints: []`, and is refused with a `PaymentRequestError` by `prepare()` until Coco
  validates NUT-05 melt support and prices method fees (`mf`).
- `wallet.sweep()` rejects a seed that is not a 64-byte `Uint8Array` with a `ProofValidationError`
  before it adds the mint. A seed of 16 to 63 bytes could be swept before.
- A bolt11 mint quote whose amount differs from the requested amount is rejected, locked or not:
  by cashu-ts for a locked quote, with a `MintQuoteValidationError` for an unlocked one, which was
  not checked before.
- Restore and Sweep send restore batches no larger than the mint's advertised `max_array_length`.
- Sweep now uses cashu-ts's `batchRestore()`, which stops strictly after 300 consecutive empty
  counters (matching NUT-13); older versions could occasionally find proofs just past that gap via
  pre-dispatched waves. Restore retains the previous wave-based scan.

Changes from cashu-ts that reach Coco callers:

- `Amount` throws on implicit numeric coercion, rejects a value above the u64 maximum, and accepts
  only a genuine instance: an `Amount` copied by prototype or wrapped in a `Proxy` (as reactive
  state libraries do) is rejected.
- `getDecodedToken` rejects a token in standard base64, as NUT-00 mandates url-safe base64.
- `getTokenMetadata().incompleteProofs` is now `proofAmounts` (amounts only). Callers that inspect
  proof secrets, locks, or keyset IDs before receiving need a separate decode path
  (`getDecodedToken(token, [])` throws on shortened keyset IDs when the mint's keysets aren't known
  yet).
- `OutputDataLike.spendInfo` is optional.
- `new PaymentRequest(...)` now takes an options object instead of positional arguments (passing
  positional arguments silently produces `undefined` fields), new `creqA` strings are url-safe, and
  `PaymentRequest.singleUse` can be `undefined`.
- Keyset choice is version-first: a newer-version keyset wins over a cheaper older one.
- v2 (`01`-prefix) keysets whose unit contains characters outside `[a-z0-9_-]+` (such as `usd.cent`)
  now fail NUT-02 keyset ID verification and are skipped during mint sync and Restore rather than
  scanned.
- Creating a bolt11 melt quote fails when the mint's `request` differs from the invoice sent.
- On HTTP responses, a bolt11 payment preimage that does not match the invoice (including an empty
  string) reads as absent whenever the mint's answer carries the invoice. WebSocket (NUT-17) quote
  notifications bypass cashu-ts HTTP normalization and keep the mint's raw `payment_preimage` value.
- An HTTP quote response with an empty unit is rejected, and creating a quote rejects a response
  whose unit differs from the wallet's (refreshing an existing quote does not re-check the unit
  against the wallet).
- A melt quote that charges more than the invoice (bolt11) or the explicit amount (bolt12), and an
  onchain melt quote for another amount than requested, are rejected.
- A bolt12 mint quote for another amount than requested is rejected.
- A melt quote with an empty `request`, and a quote lookup answered for another quote id, are
  rejected.
- A paid bolt12 or onchain mint quote past its expiry is sent to the mint instead of being refused
  locally, so it is minted if the mint allows it.
- A request with a body no longer follows a redirect: a mint that answers a POST with a 307 or 308
  now fails the request.
- A malformed mint info response (no well-formed `nuts`, or a malformed NUT-04 or NUT-05 section)
  is rejected; other malformed sections are dropped, and overlong contact and URL lists are cut.
- An OIDC provider whose https discovery document names an http endpoint is refused.
- Re-exported types: in `MintInfo`, a NUT-04/05 method entry's `method_name`, `min_amount` and
  `max_amount` are optional in the type, and `Proof.dleq` requires `r`.

The following changes apply when upgrading from cashu-ts RC.13 to RC.15.

- Pass an array to `wallet.spendOptions(proofs, options)`. It returns one result per proof in
  input order. `keyPathHeldBy` identifies who holds the key path and `othersCanSpendAt` gives
  the earliest known competing spend time in Unix seconds (zero for immediate access). Its
  absence does not guarantee exclusive control.
- Await `recoverV3SecretKeys()`. Recovery scans now yield and accept an optional abort signal.
- Melt refuses spends that reveal a hashlock preimage. Swap the locked proofs first, then melt
  the resulting proofs.
- Malformed tokens, payment requests, proof JSON and mint responses now fail more consistently
  with `CTSError`. Quote checks also reject mismatched responses.
- NUT-11 rejects tags with a key but no value. Refund keys without a locktime have no effect.
  Witness normalization drops entries that are not Schnorr signatures.
- `OIDCAuth` defaults to a five-minute `requestTimeout` for each discovery and token request,
  including reading the body. Set the timeout in milliseconds or use `Infinity` to disable it.
- Swap, Mint, Batch Mint and Melt previews can include the mint's NUT-06 `mintPubkey`. When
  present, the SDK checks it at completion to prevent submitting the preview to a different mint.
