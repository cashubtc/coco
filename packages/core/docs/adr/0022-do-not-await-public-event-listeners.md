---
status: accepted
---

# Do not await public event listeners

A committed event can be published while the coordinator still holds an operation or mint lock.
A listener that awaits a command using that lock would block the publisher from releasing it.
The same cycle arises when a listener awaits Coco Session disposal and disposal drains the
Background Processor that published the event.

Coco takes a snapshot of registrations for each emission. When dispatch reaches a listener
registered through `Manager` or `PluginContext`, it calls the listener immediately in registration
order and continues without awaiting its result. Deferring the entire dispatch would let a command
return before a Background Processor has scheduled its work. Internal listeners retain their
existing awaited delivery while core still depends on that ordering.

Synchronous throws and rejected promises are reported by event name only. Neither affects the
committed result or later delivery. A one-shot registration is consumed before calling the
listener, even if overlapping emissions captured it.

## Consequences

Listener work can overlap other listeners, commands and disposal. Applications and plugins must
track completion themselves when it matters. An application listener can await disposal.
Plugin lifecycle hooks and returned cleanup functions remain awaited, so a cleanup must avoid
waiting for work that depends on disposal completing.

This changes no transaction boundaries, background owner shutdown guarantees or plugin authority.
See [ADR-0011](0011-compose-wallet-transactions-in-the-owning-coordinator.md),
[ADR-0014](0014-let-proof-watcher-shutdown-finish-started-work.md) and
[ADR-0021](0021-plugins-use-consumer-apis-and-registration-hooks.md).
