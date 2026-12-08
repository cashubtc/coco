---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': patch
---

Replace plugin service access with declared consumer APIs and incoming transport registration.
Move every dependency to `required`, change `ctx.services` to the corresponding nested path on
`ctx.api`, and remove `optional`. Startup and late registration reject an unavailable capability
before the plugin runs. See the [complete service-key migration table](https://cashubtc.github.io/coco/pages/plugins.html#migrate-from-the-service-map).
