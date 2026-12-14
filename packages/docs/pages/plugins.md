# Plugins

Plugins extend a Coco Session using the same public consumer APIs an application uses. Every plugin
receives a `PluginContext` exposing `mint`, `wallet`, `history`, `ops`, `quotes`, `paymentRequests`,
and event subscriptions (`on`, `once`, `off`), along with dedicated registration hooks for
extensions and incoming payment transports.

<span id="plugin-extensions"></span>
<span id="registering-an-extension"></span>
<span id="typescript-support"></span>

## Basic plugin structure

```ts
import type { Plugin } from '@cashu/coco-core/plugin';

interface BalanceWidget {
  spendableSat(): Promise<string>;
}

declare module '@cashu/coco-core/plugin' {
  interface PluginExtensions {
    balanceWidget: BalanceWidget;
  }
}

export const balanceWidget: Plugin = {
  name: 'balance-widget',
  onInit(ctx) {
    const widget: BalanceWidget = {
      async spendableSat() {
        const balance = await ctx.wallet.balances.total({ units: ['sat'] });
        return balance.spendable.toString();
      },
    };
    ctx.registerExtension('balanceWidget', widget);
  },
};
```

<span id="using-extensions"></span>

## Registering plugins

```ts
const manager = await initializeCoco({ repo, seedGetter, plugins: [balanceWidget] });
const spendable = await manager.ext.balanceWidget.spendableSat();
await manager.dispose();
```

Use `manager.use(plugin)` to install a plugin on a running session.

The application owns the Coco Session, supplies any signer to plugins that need one, manages
keyring secrets and mint auth sessions, chooses upgrades, and calls `dispose()`.

## Plugin context {#available-services}

`PluginContext` from `@cashu/coco-core/plugin` exposes Coco's safe consumer APIs at the same names
as `Manager`, plus registration hooks:

| Member                                      | Type / Purpose                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `mint`                                      | `MintApi` — add, trust, untrust, and inspect mints.                                               |
| `wallet`                                    | `WalletApi` — read `wallet.balances`, receive, decode/encode tokens, restore, and sweep.          |
| `history`                                   | `HistoryApi` — read wallet history entries and look up operation IDs.                             |
| `ops`                                       | `OpsApi` — `send`, `receive`, `mint`, `melt`, and `mintSwap` operations.                          |
| `quotes`                                    | `QuoteApi` — create, import, inspect, and refresh mint and melt quotes.                           |
| `paymentRequests`                           | `PaymentRequestsApi` — parse, prepare, execute, and manage incoming payment requests.             |
| `on`, `once`, `off`                         | Subscribe to any public Coco event with its complete consumer payload (`on`/`once` return unsub). |
| `registerExtension(key, api)`               | Expose a typed extension on `manager.ext.<key>`.                                                  |
| `registerIncomingPaymentTransport(handler)` | Supply an incoming payment request transport handler and obtain its unregister cleanup function.  |

Session controls and secret-bearing surfaces stay off `PluginContext`: `keyring`, `auth`,
`dispose`, `use`, `ext`, `subscriptions`, `ensureSubscriptions`, `reconcile`, Wallet Seed access, and internal
services are owned by the application.

### Sync an external quote

Choose whether to trust the mint before calling `ctx.mint.addMint(mintUrl, { trusted: true })`. On
restart, call `ctx.ops.mint.listByQuote({ mintUrl, quoteId })` to find existing work. For a new
BOLT11 payment, import its snapshot with
`ctx.quotes.mint.import({ mintUrl, method: 'bolt11', quote: snapshot })`, pass the returned quote
and amount to `ctx.ops.mint.prepare({ quote, amount })`, then execute by operation ID. Coco owns
proof selection, Output Allocation, and Operation Recovery.

### Register an incoming transport

`PaymentRequestReceiveTransportHandler` and `PaymentRequestReceiveTransportCreateInput` are
available from `@cashu/coco-core/plugin`. Coco calls the handler's `activate` and `deactivate`
methods for an incoming request. The optional `createRequestTransport` method supplies a transport
target. Deliver received payloads through `ctx.paymentRequests.incoming.ingestPayload(...)`.

```ts
import type { Plugin, PaymentRequestReceiveTransportHandler } from '@cashu/coco-core/plugin';

export function postPlugin(
  createHandler: (
    deliver: (payload: string) => Promise<void>,
  ) => PaymentRequestReceiveTransportHandler,
): Plugin {
  return {
    name: 'post',
    onInit(ctx) {
      const handler = createHandler(async (payload) => {
        await ctx.paymentRequests.incoming.ingestPayload(payload, { transport: 'post' });
      });
      return ctx.registerIncomingPaymentTransport(handler);
    },
  };
}
```

### Subscribe to events

`ctx.on`, `ctx.once`, and `ctx.off` receive the same event names and payloads as `manager.on`,
`manager.once`, and `manager.off`. A listener for `send:pending` receives the outgoing token even
for sends initiated by the application or a different plugin. Coco owns event publication. Return
the unsubscribe function from `on` or `once` in a hook to clean up on disposal.

Coco no longer waits for plugin event listeners to finish before invoking the next listener or
completing a command. Track asynchronous work explicitly if cleanup depends on it. Unsubscribing
does not cancel work already started. See [Event delivery](../starting/subscriptions.md#event-delivery).
Coco still awaits lifecycle hooks and the cleanup functions they return.

<span id="plugin-initialization-order"></span>
<span id="oninit-ctx"></span>
<span id="onready-ctx"></span>
<span id="ondispose"></span>

## Lifecycle hooks

Coco calls configured plugins' `onInit(ctx)` hooks in order, then their `onReady(ctx)` hooks,
before starting background owners and startup recovery. Each hook can return a cleanup function,
synchronously or asynchronously. A late registration runs its hooks in the same order.
`ctx.registerExtension(key, api)` makes the extension available through `manager.ext`.
Augment `PluginExtensions` on `@cashu/coco-core/plugin` for typed access.

<span id="extension-conflicts"></span>

### Error handling

Ordinary hook errors are logged. A duplicate extension key raises `ExtensionRegistrationError`,
and installing the same plugin instance twice raises `DuplicatePluginRegistrationError`.
Session disposal waits for pending plugin lifecycle work, invokes `onDispose()` and drains returned
cleanups in reverse registration order. Disposal attempts every cleanup and reports collected
failures in an `AggregateError`.

<span id="migrating-history-operation-lookups"></span>
<span id="migrating-from-proofservice-and-counterservice"></span>

## Migrate from the service map

Replace `ctx.services` with the consumer APIs on `ctx`, and remove `required`, `optional`, and
`ServiceKey` / `ServiceMap`. The plugin entry point remains `@cashu/coco-core/plugin`.

| Former key                     | Migration                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mintService`                  | Use `ctx.mint` (`MintApi`).                                                                                                                      |
| `walletService`                | Use `ctx.ops` and `ctx.wallet`. Wallet Instances and their caches are internal.                                                                  |
| `keyRingService`               | Have the application supply a signer. The host owns `manager.keyring` and secret-key export.                                                     |
| `seedService`                  | The application owns the Wallet Seed. Supply the specific signing behavior the plugin needs.                                                     |
| `walletRestoreService`         | Use `ctx.wallet.restore` or `ctx.wallet.sweep`.                                                                                                  |
| `tokenService`                 | Use `ctx.wallet.decodeToken` / `ctx.wallet.encodeToken`, or import token helpers from `@cashu/coco-core`.                                        |
| `historyService`               | Use `ctx.history` (`HistoryApi`), including `getOperationIdForHistoryEntry`, or observe `history:updated` via `ctx.on`.                          |
| `sendOperationService`         | Use `ctx.ops.send`.                                                                                                                              |
| `receiveOperationService`      | Use `ctx.ops.receive` or `ctx.wallet.receive`. For incoming payment requests, use `ctx.paymentRequests.incoming`.                                |
| `meltOperationService`         | Use `ctx.ops.melt`.                                                                                                                              |
| `mintOperationService`         | Use `ctx.ops.mint`.                                                                                                                              |
| `quotes`                       | Use `ctx.quotes`.                                                                                                                                |
| `balances`                     | Use `ctx.wallet.balances`.                                                                                                                       |
| `paymentRequestService`        | Use `ctx.paymentRequests`.                                                                                                                       |
| `paymentRequestReceiveService` | Use `ctx.registerIncomingPaymentTransport(handler)` to supply a transport and `ctx.paymentRequests.incoming` for request and payload operations. |
| `subscriptions`                | The app owns transport repair through `manager.ensureSubscriptions()` and coordinates plugin synchronization on foreground changes.              |
| `eventBus`                     | Use `ctx.on`, `ctx.once`, and `ctx.off`. Coco owns event publication.                                                                            |
| `logger`                       | Pass the application's logger into the plugin when constructing it.                                                                              |

Earlier versions also exposed `proofService` and `counterService`. Read balances through
`ctx.wallet.balances` and move value through `ctx.ops`. Coco owns direct proof and Output Counter
mutations. For older `transactionService` integrations, move each workflow to the corresponding
operation or payment request API on `ctx`.

The NPubCash plugin needs a compatible release before this change merges. Its maintainers own that
migration, including replacing historical subscription pause/resume listeners with application-owned
synchronization. Cocod already supplies the account signer.
