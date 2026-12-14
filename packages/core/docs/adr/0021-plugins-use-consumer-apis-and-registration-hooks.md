---
status: accepted
---

# Plugins use consumer APIs and dedicated registration hooks

The application trusts the plugins it installs with the wallet actions available on `PluginContext`.
Plugins perform wallet actions through Coco's consumer APIs rather than internal services. This
extends the balances and quotes precedent in
[ADR-0015](0015-plugins-get-no-direct-proof-or-counter-authority.md). Applications and plugins
then follow the same operation and recovery rules, and core can change its internal services
without making each service method a compatibility commitment.

Every plugin receives the same fixed `PluginContext` with no per-plugin capability declarations
(`required` and `optional` are removed). Because plugins are trusted code and all consumer APIs
are always present on a Coco Session, omitting per-plugin declarations avoids maintaining a second
parallel API allowlist and keeps `Plugin`, `PluginContext`, `CocoConfig`, `initializeCoco()`, and
`manager.use()` plain, non-generic interfaces.

`PluginContext` exposes Coco's safe consumer facades directly at the same names as `Manager`:

- `mint` (`MintApi`)
- `wallet` (`WalletApi`)
- `history` (`HistoryApi`)
- `ops` (`OpsApi`)
- `quotes` (`QuoteApi`)
- `paymentRequests` (`PaymentRequestsApi`)
- `on`, `once`, `off` for every public Coco event with the same payload an application receives
  (Coco owns event publication; no `emit` method is exposed)

The application owns the Coco Session, including plugin installation, keyring secret management,
mint auth sessions, subscription transport repair, and session disposal. Wallet Seed access,
`keyring`, `auth`, `dispose`, `use`, `ext`, `subscriptions`, `ensureSubscriptions`, and session
recovery helpers stay outside `PluginContext`.

A plugin can still participate in the session lifecycle (`onInit`, `onReady`, `onDispose`), return
cleanup functions, and expose its own typed API through `ctx.registerExtension` and `manager.ext`.

When a plugin supplies behavior that Coco calls, core exposes a dedicated registration hook on
`PluginContext`. For incoming payment request transports, `ctx.registerIncomingPaymentTransport(handler)`
registers the handler for Coco to activate and deactivate and returns its unregister function,
which can be returned directly from a lifecycle hook as cleanup. The transport delivers received
payloads through `ctx.paymentRequests.incoming.ingestPayload(payload)`.

## Migration

The breaking release replaces `ctx.services` with `PluginContext`'s consumer APIs and registration
hooks in one step and removes `required` and `optional`. Its migration guide maps each former
service key to its consumer-API replacement or explains which responsibility moves to the
application. The maintainers also own the NPubCash plugin and will adapt it before the Coco
interface change merges.
