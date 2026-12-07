# Normalize mint quote responses in the transport that receives them

Status: accepted

cashu-ts `Mint` and `Wallet` APIs own normalization of HTTP mint quote responses. Coco owns its
WebSocket transport and normalizes complete mint quote notifications locally using cashu-ts
`JSONInt.parse` and `Amount`. NUT-17 delivers the full quote response, so a notification carries
the evidence needed for a Quote Observation without a follow-up HTTP check. Coco drops incomplete
notifications. Both transports feed Coco’s canonical Mint Quote model and Quote Observation
resolution before operation advancement.

For complete older quotes, Coco takes an omitted method from the subscription kind and represents
an omitted Remote Quote Update Time as `null`. Only fixed BOLT11 quotes can supply both accounting
values through their amount and legacy state. Public mint quote subscription callbacks receive
`Amount` values for both counters and any numeric quote amount across all three methods, whether
the observation came from the WebSocket or polling.

For each subscribed quote, Coco suppresses repeated identical normalized observations across
WebSocket and polling deliveries. A newer `updated_at` reaches the subscription callback even
when it is the only change. The watcher persists that newer Remote Quote Update Time without
emitting a `mint-quote:updated` event for freshness alone.
