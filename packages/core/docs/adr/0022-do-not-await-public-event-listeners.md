---
status: accepted
---

# Invoke core event listeners without awaiting their promises

A coordinator can publish a committed event while holding an operation or mint lock. Waiting for
a listener that needs the same lock prevents the coordinator from releasing it. The same cycle
arises when a listener awaits Coco Session disposal and disposal drains the Background Processor
that published the event.

`EventBus.emit()` returns `void`. Each emission snapshots the registrations and invokes them
synchronously in registration order. This applies equally to internal subscribers, applications
and plugins. Deferring the entire dispatch would let a command return before a Background
Processor has scheduled its work or a cache has been invalidated. Nested emissions take their
own snapshots. A one-shot registration is consumed before calling the listener, even if a nested
emission reaches it first.

The bus reports synchronous throws and rejected promises by event name only. Neither a listener
failure nor a reporting failure interrupts delivery, changes the committed result or triggers
another remote request.

## Consequences

Coordinators publish after commit. When a listener needs to see unlocked state, the coordinator
retains the committed snapshot and publishes after releasing its locks. Mint Swap does this for
the parent and its children. Required coordination belongs in the command itself. For example,
trust revocation retires subscriptions and restores authorized recovery observations before
publishing `mint:untrusted`.

Background Watchers and Background Processors accept work during dispatch and own its execution
and shutdown. Their existing drain guarantees still apply. In particular, the proof-state watcher
can leave started processing to finish under [ADR-0014](0014-let-proof-watcher-shutdown-finish-started-work.md).
Removing the listener wait eliminates the original deadlock without changing that shutdown policy.

Listener work can overlap other listeners, commands and disposal. Applications and plugins must
track completion themselves when it matters. An application listener can await disposal.
Plugin lifecycle hooks and returned cleanup functions remain awaited, so a cleanup must avoid
waiting for work that depends on disposal completing.

See [ADR-0011](0011-compose-wallet-transactions-in-the-owning-coordinator.md),
[ADR-0017](0017-fix-background-owner-selection-for-a-coco-session.md),
[ADR-0020](0020-mint-swap-exclusively-coordinates-its-children.md) and
[ADR-0021](0021-plugins-use-consumer-apis-and-registration-hooks.md).
