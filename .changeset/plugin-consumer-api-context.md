---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': patch
---

Replace the plugin service map (`ctx.services`, `ServiceMap`, `ServiceKey`, `required`, and `optional`)
with a fixed consumer-API `PluginContext` and dedicated incoming transport registration hook.
Plugins now access `ctx.mint`, `ctx.wallet`, `ctx.history`, `ctx.ops`, `ctx.quotes`,
`ctx.paymentRequests`, `ctx.on`/`ctx.once`/`ctx.off`, `ctx.registerExtension`, and
`ctx.registerIncomingPaymentTransport` directly without capability declarations. See the
[complete service-key migration table](https://cashubtc.github.io/coco/pages/plugins.html#migrate-from-the-service-map).

One-shot event subscriptions (`once`) on `Manager` and `PluginContext` now fire at most once across
overlapping emissions.
