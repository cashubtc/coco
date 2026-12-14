---
status: accepted
---

# Separate startup repair from full reconciliation

A Coco Session repairs interrupted work at startup. Polling every waiting operation delayed
initialization, duplicated Background Watcher requests and could start issuance even with automatic
claiming disabled. Hosts that drive the Wallet manually now request catch-up explicitly.

After plugin initialization and legacy Mint Quote import, the selected ordinary watchers and
processors start. `Manager.reconcile({ mode: 'repair' })` then repairs interrupted transitions and
local bookkeeping. Repair can contact mints to resolve authorized work. It completes pending Sends
only from sufficient local spent evidence, links incoming payment attempts around one shared
Receive sweep, and recovers executing Mint and Batch Mint requests. It leaves untouched prepared
operations, routine pending checks and new issuance alone. Enabled owners can independently
observe and advance work. Legacy import and activation of active incoming transports (after repair)
belong to startup and are never repeated by reconciliation.

This revises [ADR-0017](0017-fix-background-owner-selection-for-a-coco-session.md). Session repair
owns the single startup repair of due Mint Swaps even when their processor is disabled. It stops at
a waiting state without redispatching payment or starting destination issuance. The selected processor
starts last, registers interests, progresses from cached evidence and schedules future work.
[Parent authority](0020-mint-swap-exclusively-coordinates-its-children.md) and retry deadlines apply.

Explicit `Manager.reconcile()` defaults to full. After repair it checks pending Sends and Melts,
observes eligible Mint Quotes, advances existing pending Mint Operations and reconciles due Mint
Swaps, including funded destinations. It creates no claims for unowned quotes. Compatible Mint Quote
checks use NUT-29. On definitive downgrade, this one-shot pass checks outstanding quotes singly
through the request limiter because there may be no later polling turn. Watcher cadence and the
target isolation of `quotes.mint.refresh()` follow [ADR-0006](0006-target-isolate-explicit-quote-checks.md).

Overlapping callers share repair. A full caller adds or joins one pending pass, while repair callers
return after repair. Repair requested during pending checks waits for those checks to settle and
joins one new repair pass. Neither phase rescans for concurrent work or drains the Mint Operation
Processor. Discovery errors reject callers waiting on the affected phase. Individual remote failures
leave other work eligible. Disposal closes admission and drains started reconciliation.

The host owns reconciliation, outside [PluginContext](0021-plugins-use-consumer-apis-and-registration-hooks.md).
`ensureSubscriptions()` repairs networking only. Family `ops.*.recovery.run()` calls retain their
scope during the v3 migration.
