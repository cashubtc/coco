---
status: accepted
---

# Plugins use consumer APIs and dedicated registration hooks

The application trusts the plugin version it installs or upgrades with the wallet actions that
version declares. Coco uses the declaration to supply the requested interfaces. Adding a declared
dependency in a later version takes effect when the application adopts that version.

Plugins perform wallet actions through consumer APIs. This extends the balances and quotes
precedent in [ADR-0015](0015-plugins-get-no-direct-proof-or-counter-authority.md). Applications
and plugins then follow the same operation rules, and core can change its internal services
without making each service method a compatibility commitment.

Plugins declare dependencies by consumer API group, such as `wallet.balances` or `ops.send`.
Core selects the methods in each group based on concrete plugin workflows and expands the
interface as new uses arise. Adding a consumer method therefore requires a separate decision
about its availability to plugins. Coco rejects registration before
the plugin's first lifecycle hook if a required group is unavailable. The error identifies the
plugin and the missing capability.

Each path in `required` appears at the same nested path on `ctx.api`. For example, declaring
`ops.send` gives the plugin `ctx.api.ops.send`. The host constructs this object at runtime
with only the declared paths and their supported methods. Every declared dependency is required.
An unavailable dependency rejects `initializeCoco()` during startup. On a running Coco Session,
`manager.use(plugin)` throws synchronously and the session remains usable.

A plugin with `required: []` receives an empty `ctx.api`. It can still participate in the
session lifecycle, return cleanup functions, and expose its own API through `ctx.registerExtension`.

The `events` capability grants subscription to every public Coco event through `on` and
`once`, with the same payload an application receives. For example, a plugin listening to
`send:pending` receives the outgoing token even when another caller initiated the send. This
keeps subscriptions simple and follows the trusted-plugin model. Coco owns event publication.

The application owns the Coco Session, including plugin installation and session disposal.
It supplies signers to plugins that need them. Wallet Seed access and secret-key export stay
outside the plugin context.

A plugin can also supply behavior that Coco calls. Core exposes a dedicated registration hook for
that purpose. For example, an incoming payment transport supplies a handler for Coco to activate
and deactivate. The plugin declares `incomingPaymentTransports` and returns the cleanup function
from `ctx.api.incomingPaymentTransports.register(handler)`. If it also delivers received payloads,
it separately declares `paymentRequests.incoming` and calls
`ctx.api.paymentRequests.incoming.ingestPayload(payload)`.

## Migration

The breaking release replaces `ctx.services` with `ctx.api` in one step and removes the
`optional` declaration. Its migration guide will map each former service key to its supported
replacement or explain which responsibility moves to the application. The maintainers also own
the NPubCash plugin and will adapt it before the Coco interface change merges.
