# Keep explicit quote checks target-isolated

An Explicit Quote Check is caller-scoped work. A single-quote check uses the requested quote through the
single-quote endpoint and never recruits or waits for Background Watcher interests. An unrelated
quote therefore cannot make the explicit caller fail.

Background Watchers may batch compatible mint quote checks by normalized mint and Built-in Payment
Method. When a batch opportunity reports definitive incompatibility, batch-size rejection, a
malformed response, or validation rejection, Coco marks only that mint-and-method group batch
unavailable for the current Coco Session. The failed opportunity performs no individual fan-out.
Later polling turns check one quote at the configured cadence, preserving normal fairness and
requeueing behavior.

Network failures, authentication interruptions, rate limits, and server failures do not set the
marker. An applied and committed mint metadata refresh clears the affected mint's markers.
An older observation or an ordinary timestamp tie is ignored and publishes no refresh event.
An explicit refresh or a keyset rejection can force a new observation within the same protocol
second. The accepted observation replaces the snapshot, publishes the refresh event and clears
the markers. A superseded response cannot force a tie.
A new Coco Session starts without downgrade state. The policy has no recursive splitting,
adaptive learned limit, internal retry loop, or persisted compatibility state.

[ADR-0023](0023-separate-startup-repair-from-full-reconciliation.md) allows a one-shot full
reconciliation to check outstanding quotes singly through the rate limiter after batch downgrade.
The watcher policy above and target isolation of `quotes.mint.refresh()` are unchanged.
