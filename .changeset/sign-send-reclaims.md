---
'@cashu/coco-core': patch
'@cashu/coco-adapter-tests': patch
---

Save Cashu v3 input witnesses before submitting a Send reclaim. Recovery resumes interrupted
signing with the original outputs and reuses saved witnesses on replay. The reclaim stays part
of the original Send. Public v3 keyset admission remains disabled.

Custom implementations of `SendOperationRepository` must preserve the optional
`reclaimData.inputWitnesses` map across transitions and restarts. Bundled adapters already
store the entire reclaim plan. No schema change or backfill is required.
