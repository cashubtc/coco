---
'@cashu/coco-core': major
'@cashu/coco-adapter-tests': patch
---

Replace plugin service access with declared consumer APIs and incoming transport registration.
Move every dependency to `required`, change `ctx.services` to the corresponding nested path on
`ctx.api`, and remove `optional`. An unavailable capability rejects the entire startup list before lifecycle hooks run.
Late registration rejects the affected plugin synchronously. See the [complete service-key migration table](https://cashubtc.github.io/coco/pages/plugins.html#migrate-from-the-service-map).

One-shot event subscriptions on the Manager and the plugin events API now fire once across
overlapping emissions.
