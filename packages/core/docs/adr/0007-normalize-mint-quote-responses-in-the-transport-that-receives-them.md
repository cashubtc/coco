# Normalize mint quote responses in the transport that receives them

Status: accepted

NUT-17 sends the full method-specific Mint Quote in `params.payload`. Coco keeps its WebSocket
transport and decodes that quote locally with cashu-ts `JSONInt.parse` and `Amount`, preserving
integers above JavaScript’s safe range. HTTP creation, explicit checks and scheduled polling use
cashu-ts to normalize their responses. A WebSocket notification needs no follow-up HTTP check.
[NUT-17 notifications](https://github.com/cashubtc/nuts/blob/main/17.md#notifications) · [NUT-04 mint quotes](https://github.com/cashubtc/nuts/blob/main/04.md#requesting-a-mint-quote)

At cashu-ts `5.0.0-rc.4`, the HTTP quote normalizer is private, `Wallet.checkMintQuote` fetches by
ID, and the SDK WebSocket parses frames with ordinary JSON. An upstream pure normalizer could
replace Coco’s conversion if it accepts a decoded payload and enforces the same accounting rules.
[Pinned HTTP normalizer](https://github.com/cashubtc/cashu-ts/blob/35cf7a63fdef28b960c148aa4d6db0c708968673/src/mint/Mint.ts#L1249-L1373) · [WebSocket dispatch](https://github.com/cashubtc/cashu-ts/blob/35cf7a63fdef28b960c148aa4d6db0c708968673/src/transport/WSConnection.ts#L300-L373)

CDK `0.17.0-rc.0` sent complete quotes for all three methods with `method` and `updated_at`
omitted. Coco takes the method from the subscription kind and records unknown Remote Quote Update
Time as `null`. Public subscription callbacks receive `Amount` for both counters and any numeric
quote amount on either transport. An amountless BOLT12 offer keeps `amount: null`.

Quote import and WebSocket delivery share the BOLT11 conversion. Complete counters determine the
compatibility state. When both counters are absent on a fixed quote of amount A, `UNPAID` gives
(0, 0) paid and issued, `PAID` gives (A, 0), and `ISSUED` gives (A, A).
BOLT12 and on-chain notifications require both counters and a quote-lock pubkey. Coco drops
incomplete frames before delivery. [Legacy BOLT11 schema](https://github.com/cashubtc/nuts/blob/2a431f673e/23.md#mint-quote) · [BOLT12](https://github.com/cashubtc/nuts/blob/main/25.md#mint-quote) · [On-chain](https://github.com/cashubtc/nuts/blob/main/30.md#mint-quote)

The subscription transport delivers every valid Quote Observation from WebSocket and polling
without transport-level deduplication. `QuoteLifecycle` and the watchers own idempotency and
change detection against persisted state: a newer `updated_at` with unchanged accounting persists
silently, and `mint-quote:updated` emits only for meaningful changes. The integration tests hold
polling while exercising live frames. They use a fixed USD BOLT12 offer because the pinned CDK fake
wallet reports `Cannot convert units` for an amountless USD offer. [Integration tests](../../test/integration/MintQuoteNotifications.test.ts)
