# Keep explicit quote checks target-isolated

An Explicit Quote Check is caller-scoped work. A single-quote check uses the requested quote through the
single-quote endpoint and never recruits or waits for Background Watcher interests. An unrelated
quote therefore cannot make the explicit caller fail.

Background Watchers may batch compatible mint quote checks by normalized mint and Built-in Payment
Method. Definitive incompatibility, batch-size rejection, validation rejection by the batch
endpoint, or a malformed wire response marks only that mint-and-method group batch unavailable
for the current Coco Session. The failed opportunity performs no individual fan-out. Later polling
turns check one quote at the configured cadence, preserving normal fairness and requeueing behavior.

`QuoteLifecycle` handles conflicts with canonical quote identity fields and invalid issuance
accounting without downgrading NUT-29 batching.

Network failures, authentication interruptions, rate limits, and server failures do not set the
marker. An applied and committed mint metadata refresh clears the affected mint's markers.
An older observation or an ordinary timestamp tie is ignored and publishes no refresh event.
An explicit refresh or a keyset rejection can force a new observation within the same protocol
second. The accepted observation replaces the snapshot, publishes the refresh event and clears
the markers. A superseded response cannot force a tie.
A new Coco Session starts without downgrade state. The policy has no recursive splitting,
adaptive learned limit, internal retry loop, or persisted compatibility state.
