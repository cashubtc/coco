# Plugins

An application trusts the plugin version it installs with the wallet actions that version declares.
Each path in `required` appears at the same path on `ctx.api`. A plugin that declares
`wallet.balances` can read balances with the same unit handling as the application.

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

export const balanceWidget: Plugin<['wallet.balances']> = {
  name: 'balance-widget',
  required: ['wallet.balances'],
  onInit({ api, registerExtension }) {
    const widget: BalanceWidget = {
      async spendableSat() {
        const balance = await api.wallet.balances.total({ units: ['sat'] });
        return balance.spendable.toString();
      },
    };
    registerExtension('balanceWidget', widget);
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

A plugin written inline in a startup array literal or a `manager.use` call infers its
capabilities from `required`. For plugins defined separately or selected conditionally, annotate each definition,
for example with `satisfies Plugin<['events']>`. This also supplies the hook context for an
object literal written inside a conditional branch. A bare `Plugin` or `CocoConfig` annotation
widens the declaration and gives inline hooks an empty API type. A typed configuration can
preserve each plugin's declaration with `CocoConfig<[typeof firstPlugin, typeof secondPlugin]>`.

The application owns the Coco Session, supplies any signer to the plugin, chooses upgrades,
and calls `dispose()`. Upgrading a plugin grants the capabilities declared by the new version.

Use `manager.use(plugin)` on a running session. An unavailable capability throws synchronously
and the session stays usable. During startup it rejects `initializeCoco()` with a
`CocoInitializationError`. Both errors name the plugin and capability before the affected plugin
runs a hook.

## Supported capabilities {#available-services}

`PluginCapability` from `@cashu/coco-core/plugin` names the supported paths. The table lists every
method a plugin receives. Each method delegates to the corresponding consumer API, except for the
dedicated transport registration hook. Adding a method to a consumer API requires a separate
decision to expose it to plugins.

| Path                        | Methods                                                     | Use                                                                                                        |
| --------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `wallet.balances`           | `byMint`, `byMintAndUnit`, `byUnit`, `total`, `totalByUnit` | Read balance snapshots.                                                                                    |
| `ops.send`                  | `prepare`, `execute`                                        | Send ecash through a recoverable Send Operation.                                                           |
| `mint`                      | `addMint`, `isTrustedMint`                                  | Add a mint with an explicit trust choice or check its trust.                                               |
| `quotes.mint`               | `import`                                                    | Import an external BOLT11 quote into the canonical store.                                                  |
| `ops.mint`                  | `listByQuote`, `prepare`, `execute`                         | Find a Mint Operation by quote identity, prepare issuance, or resume execution.                            |
| `paymentRequests`           | `parse`, `prepare`, `execute`                               | Pay a request, including an in-band username payment.                                                      |
| `paymentRequests.incoming`  | `ingestPayload`                                             | Deliver a payment to the incoming request workflow.                                                        |
| `incomingPaymentTransports` | `register`                                                  | Supply a transport handler and obtain its unregister function.                                             |
| `events`                    | `on`, `once`                                                | Subscribe to any public Coco event with its complete payload. Both methods return an unsubscribe function. |

Shared paths combine only the declared groups. For example, `paymentRequests` alone supplies the
payer methods. Declaring `paymentRequests.incoming` alone supplies just the incoming group.
A plugin with `required: []` receives an empty API and can still register extensions and cleanup.

### Sync an external quote

Declare `mint`, `quotes.mint` and `ops.mint`. Choose whether to trust the mint before calling
`api.mint.addMint(mintUrl, { trusted: true })`. On restart, call
`api.ops.mint.listByQuote({ mintUrl, quoteId })` to find existing work. For a new BOLT11 payment,
import its snapshot with `api.quotes.mint.import({ mintUrl, method: 'bolt11', quote: snapshot })`,
pass the returned quote and amount to `api.ops.mint.prepare({ quote, amount })`, then execute by
operation ID. Coco owns proof selection, Output Allocation and Operation Recovery.

### Register an incoming transport

`PaymentRequestReceiveTransportHandler` and `PaymentRequestReceiveTransportCreateInput` are
available from the plugin subpath. Coco calls the handler's `activate` and `deactivate` methods
for an incoming request. The optional `createRequestTransport` method supplies a transport target.
A plugin delivering a payload must separately declare `paymentRequests.incoming`.

```ts
import type { Plugin, PaymentRequestReceiveTransportHandler } from '@cashu/coco-core/plugin';

export function postPlugin(
  createHandler: (
    deliver: (payload: string) => Promise<void>,
  ) => PaymentRequestReceiveTransportHandler,
): Plugin<['incomingPaymentTransports', 'paymentRequests.incoming']> {
  return {
    name: 'post',
    required: ['incomingPaymentTransports', 'paymentRequests.incoming'],
    onInit({ api }) {
      const handler = createHandler(async (payload) => {
        await api.paymentRequests.incoming.ingestPayload(payload, { transport: 'post' });
      });
      return api.incomingPaymentTransports.register(handler);
    },
  };
}
```

### Subscribe to events

The `events` group receives the same event names and payloads as `manager.on` and `manager.once`.
A listener for `send:pending` receives the outgoing token even for sends initiated by the application
or a different plugin. Coco owns publication. Return the unsubscribe function from a hook to clean up
on disposal.

<span id="plugin-initialization-order"></span>
<span id="oninit-ctx"></span>
<span id="onready-ctx"></span>
<span id="ondispose"></span>

## Lifecycle hooks

Coco calls configured plugins' `onInit(ctx)` hooks in order, then their `onReady(ctx)` hooks,
before starting background owners and startup recovery. Each hook can return a cleanup function,
synchronously or asynchronously. A late registration runs its hooks in the same order.
`ctx.registerExtension(key, api)` makes the extension available through `manager.ext`.
Augment `PluginExtensions` on the plugin subpath for typed access.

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

Replace `ctx.services` with `ctx.api` and declare every dependency in `required`.
Remove `optional`. Replace `ServiceKey` with `PluginCapability`, and derive a group's selected
type from `PluginContext<['events']>['api']['events']`, for example, in place of `PluginEventBus`.
The plugin entry point remains `@cashu/coco-core/plugin`.

| Former key                     | Migration                                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mintService`                  | Use `mint.addMint` and `mint.isTrustedMint`. The app handles other mint management through `manager.mint`.                                          |
| `walletService`                | Use the declared operation group for the wallet action. Wallet Instances and their caches are internal.                                             |
| `keyRingService`               | Have the application supply a signer. The host owns key management and secret-key export.                                                           |
| `seedService`                  | The application owns the Wallet Seed. Supply the specific signing behavior the plugin needs.                                                        |
| `walletRestoreService`         | The application initiates Restore through `manager.wallet.restore`.                                                                                 |
| `tokenService`                 | Import public token encoding/decoding helpers from the package root. The app can use `manager.wallet.decodeToken` for mint-aware decoding.          |
| `historyService`               | The app reads `manager.history`, including `getOperationIdForHistoryEntry`. Declare `events` to observe history updates.                            |
| `sendOperationService`         | Use `ops.send.prepare` and `execute`. The app manages other Send lifecycle actions.                                                                 |
| `receiveOperationService`      | The app receives tokens with `manager.ops.receive`. For incoming payment requests, declare `paymentRequests.incoming`.                              |
| `meltOperationService`         | The app pays through `manager.ops.melt`.                                                                                                            |
| `mintOperationService`         | Use `ops.mint.listByQuote`, `prepare` and `execute`.                                                                                                |
| `quotes`                       | Use `quotes.mint.import` for external quotes. The app owns the remaining `manager.quotes` actions.                                                  |
| `balances`                     | Rename to `wallet.balances`. The balance methods and results carry over.                                                                            |
| `paymentRequestService`        | Use `paymentRequests.parse`, `prepare` and `execute`.                                                                                               |
| `paymentRequestReceiveService` | Declare `incomingPaymentTransports` to register a handler and `paymentRequests.incoming` to deliver payloads. The app creates and manages requests. |
| `subscriptions`                | The app owns transport repair through `manager.ensureSubscriptions()` and coordinates plugin synchronization on foreground changes.                 |
| `eventBus`                     | Declare `events`. Use the function returned by `on` or `once` to unsubscribe.                                                                       |
| `logger`                       | Pass the application's logger into the plugin when constructing it.                                                                                 |

Earlier versions also exposed `proofService` and `counterService`. Read balances through
`wallet.balances` and move value through operations. Coco owns direct proof and Output Counter
mutations. For older `transactionService` integrations, move each workflow to the
corresponding operation or payment request API in the table.

The NPubCash plugin needs a compatible release before this change merges. Its maintainers own that
migration, including replacing historical subscription pause/resume listeners with application-owned
synchronization. Cocod already supplies the account signer.
