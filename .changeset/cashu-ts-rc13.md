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
Coco never holds, selects or stores proofs on them. No repository contract changes and no
persistence migration are needed; `@cashu/coco-adapter-tests` now requires `fake-bolt11` `^0.1.1`.

Changes from Coco:

- `nutroot`-only payment requests are refused with `PaymentRequestError` by `paymentRequests.parse()`
  and `prepare()`. Requests with both a NUT-10 and a `nutroot` lock continue using the NUT-10 lock.
- Payment requests with `supportedMethods` (`sm`) parse with `payableMints: []` and are refused with
  `PaymentRequestError` by `prepare()`.
- `wallet.sweep()` now requires a 64-byte `Uint8Array` seed (throwing `ProofValidationError` before
  adding the mint) and uses `batchRestore()`, stopping strictly after 300 consecutive empty counters.
- Unlocked bolt11 mint quotes whose amount differs from the requested amount are rejected with
  `MintQuoteValidationError` (matching locked quotes).

Changes from cashu-ts that reach Coco callers:

- `Amount` throws on implicit numeric coercion, rejects values above u64 max, and rejects `Proxy`-wrapped
  or prototype-copied instances (relevant for reactive state libraries).
- `getDecodedToken` rejects standard (non-url-safe) base64 tokens, and
  `getTokenMetadata().incompleteProofs` is now `proofAmounts` (amounts only).
- `new PaymentRequest(...)` takes an options object instead of positional arguments, encodes
  url-safe `creqA`, and allows `PaymentRequest.singleUse` to be `undefined`.
- Keyset selection is version-first (a newer active version wins over a cheaper older one), and v2
  (`01`-prefix) keysets with units outside `[a-z0-9_-]+` fail NUT-02 verification and are skipped.
- Malformed tokens, payment requests, `/v1/info` payloads and mismatched or invalid mint/melt quote
  responses (including mismatched bolt11 preimages on HTTP responses) are rejected with `CTSError`.
  Paid bolt12 and onchain mint quotes past expiry are still sent to the mint.
- Requests with a body no longer follow 307/308 redirects. OIDC discovery refuses `http:` endpoints
  from `https:` documents, and OIDC discovery and token requests time out after 5 minutes.
- Re-exported types: `OutputDataLike.spendInfo` is optional, `MintInfo` NUT-04/05 `method_name`,
  `min_amount` and `max_amount` are optional, and `Proof.dleq` requires `r`.
