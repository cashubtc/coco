# Migrating from Alpha

This guide is for teams that tested Coco during the `coco-cashu-*` alpha phase
and now want to move to the current `@cashu/*` release line.

If your wallet has [outstanding alpha BOLT11 quotes](#existing-wallet-data-and-migrations),
resolve them in Coco v2 before opening it with v3.

The biggest migration is the namespace change, but this release line is also a
clean API cut. It is not a package-name-only upgrade: several alpha-era
compatibility aliases were intentionally removed.

In most codebases, the move is:

1. Replace old package names in `package.json`
2. Rewrite imports to the new `@cashu/*` names
3. Reinstall dependencies and regenerate your lockfile
4. Update any code that still uses removed alpha-era APIs

## Package rename map

| Alpha package              | Current package             |
| -------------------------- | --------------------------- |
| `coco-cashu-core`          | `@cashu/coco-core`          |
| `coco-cashu-indexeddb`     | `@cashu/coco-indexeddb`     |
| `coco-cashu-expo-sqlite`   | `@cashu/coco-expo-sqlite`   |
| `coco-cashu-sqlite3`       | `@cashu/coco-sqlite`        |
| `coco-cashu-sqlite-bun`    | `@cashu/coco-sqlite-bun`    |
| `coco-cashu-react`         | `@cashu/coco-react`         |
| `coco-cashu-adapter-tests` | `@cashu/coco-adapter-tests` |

## Update your dependencies

Replace the old alpha package names in your app:

```json
{
  "dependencies": {
    "@cashu/coco-core": "<current @cashu version>",
    "@cashu/coco-indexeddb": "<current @cashu version>"
  }
}
```

Then reinstall:

```sh
npm install
```

If you use Bun:

```sh
bun install
```

## Rewrite imports

Update import paths everywhere the old package names appear.

```ts
// before
import { initializeCoco } from 'coco-cashu-core';
import { IndexedDbRepositories } from 'coco-cashu-indexeddb';

// after
import { initializeCoco } from '@cashu/coco-core';
import { IndexedDbRepositories } from '@cashu/coco-indexeddb';
```

React projects follow the same pattern:

```tsx
// before
import { CocoCashuProvider } from 'coco-cashu-react';

// after
import { CocoCashuProvider } from '@cashu/coco-react';
```

### Public core entry points

The current `@cashu/coco-core` package has a narrower root API than the alpha
packages. Use the package root for application and React code:

```ts
import { initializeCoco, Amount, type Manager } from '@cashu/coco-core';
```

If you maintain a storage adapter or adapter contract tests, move repository
contracts, persisted operation/domain types, and serialization helpers to the
adapter subpath:

```ts
// before
import { type Repositories, serializeAmount } from '@cashu/coco-core';

// after
import { type Repositories, serializeAmount } from '@cashu/coco-core/adapter';
```

If you author plugins, move plugin lifecycle types, extension augmentation
types, and plugin errors to the plugin subpath:

```ts
// before
import type { Plugin, PluginExtensions, ServiceKey } from '@cashu/coco-core';

// after
import type { Plugin, PluginContext, PluginExtensions } from '@cashu/coco-core/plugin';
```

Concrete services, operation service classes, handler providers, transport
internals, `PluginHost`, and individual memory repository classes are not
app-facing root API in the current release line.

## Node users: move from `sqlite3` to `better-sqlite3`

The old `coco-cashu-sqlite3` package has been replaced by
`@cashu/coco-sqlite`, and the adapter now uses `better-sqlite3`.

```sh
npm remove coco-cashu-sqlite3 sqlite3
npm install @cashu/coco-sqlite better-sqlite3
```

```ts
// before
import { SqliteRepositories } from 'coco-cashu-sqlite3';
import { Database } from 'sqlite3';

// after
import { SqliteRepositories } from '@cashu/coco-sqlite';
import Database from 'better-sqlite3';
```

If you are on Bun, prefer `@cashu/coco-sqlite-bun` instead.

## Required API updates

Much of the old wallet flow API was rewritten around a saga-based operation
model. The current surface for send, receive, mint, and melt lifecycles now
lives under `OpsApi`, exposed on the manager as `manager.ops.*`.

The `@cashu/*` release line intentionally removes several deprecated alpha
compatibility surfaces. If your app still used those wrappers, you must update
that code as part of the migration.

Removed manager aliases:

- `manager.send` -> `manager.ops.send`
- `manager.receive` -> `manager.ops.receive`
- alpha-era `manager.quotes` wrappers -> use `manager.quotes.mint`,
  `manager.quotes.melt`, and then `manager.ops.*` for operation lifecycles
- `manager.recoverPendingSendOperations()` -> `manager.ops.send.recovery.run()`
- `manager.recoverPendingReceiveOperations()` -> `manager.ops.receive.recovery.run()`
- `manager.recoverPendingMeltOperations()` -> `manager.ops.melt.recovery.run()`

Removed `WalletApi` compatibility wrappers:

- `wallet.send()` -> `manager.ops.send.prepare()` and `manager.ops.send.execute()`
- `wallet.processPaymentRequest()` -> `manager.paymentRequests.parse()`
- `wallet.preparePaymentRequestTransaction()` -> `manager.paymentRequests.prepare()`
- `wallet.handle*PaymentRequest()` -> `manager.paymentRequests.execute()`

Receive compatibility note:

- `wallet.receive()` is still available as a one-shot convenience wrapper
- New receive flows should prefer `manager.ops.receive.prepare()` and
  `manager.ops.receive.execute()` so your code can inspect and manage the
  persisted operation directly
- Event listeners that migrate to the operation API should subscribe to
  `receive-op:prepared`, `receive-op:finalized`, and `receive-op:rolled-back`
- `receive:created` has been removed; completion listeners should use
  `receive-op:finalized`

Removed public service surface:

- `TransactionService` is no longer exported from `@cashu/coco-core`
- Move `transactionService` workflows to the corresponding `manager.ops` or
  `manager.paymentRequests` API. For plugins, select the supported methods in the
  [service-key migration table](../pages/plugins.md#migrate-from-the-service-map).

Breaking `WalletApi` balance changes:

- Alpha exposed only scalar balance totals; v1 removes them in favor of a
  single structured balance surface that distinguishes `spendable`,
  `reserved`, and `total`
- Use these entrypoints:
  `wallet.balances.byMint(scope?)` and
  `wallet.balances.total(scope?)`
- All scalar and breakdown helpers are removed, including
  `wallet.getBalance()`,
  `wallet.getBalances()`,
  `wallet.getTrustedBalances()`,
  `wallet.getSpendableBalance()`,
  `wallet.getSpendableBalances()`,
  `wallet.getTrustedSpendableBalances()`,
  `wallet.getBalanceBreakdown()`,
  `wallet.getBalancesBreakdown()`,
  `wallet.getTrustedBalancesBreakdown()`,
  `wallet.getBalancesByMint()`, and
  `wallet.getBalanceTotal()`

Use these forms after migrating:

```ts
// preferred
await manager.ops.send.prepare({ mintUrl, amount: 100 });
await manager.ops.receive.prepare({ token });
const mintQuote = await manager.quotes.mint.create({
  mintUrl,
  amount: 100,
  method: 'bolt11',
});
await manager.ops.mint.prepare({ quote: mintQuote, amount: 100 });
const meltQuote = await manager.quotes.melt.create({
  mintUrl,
  method: 'bolt11',
  methodData: { invoice },
});
await manager.ops.melt.prepare({ quote: meltQuote });

const balancesByMint = await manager.wallet.balances.byMint();
const trustedBalancesByMint = await manager.wallet.balances.byMint({ trustedOnly: true });
const total = await manager.wallet.balances.total();
```

Notes:

- Treat `manager.ops` as the supported replacement for the older one-shot wallet
  flow helpers
- Use `manager.paymentRequests.parse()`, `prepare()`, and `execute()` for
  payment-request handling

### React hook breaking changes

The React package changed more than just import paths. The old flow hooks were
removed and replaced with operation-oriented hooks:

- `useSend()` was removed. Use `useSendOperation()`.
- `useReceive()` was removed. Use `useReceiveOperation()`.
- `useMintOperation()` and `useMeltOperation()` are new first-class hooks for
  the quote-backed flows that previously required dropping down to the manager.

Operation hooks mirror `manager.ops.*`. Call `prepare(input)` or open an operation
by object or ID. Follow-up methods supply the selected ID for you. Catch rejected
promises where you start commands. Receive, Mint and Melt keep their initial-only
argument, `currentOperation`, `executeResult` and local action status.

If your app changes Managers, remount the provider for each
[Coco Session](../pages/react-providers.md#switching-coco-sessions).
Replacing the Manager or switching between `manager` and `config` in place now
throws. Change `sessionKey` when you start a session, even for the same Wallet.

```tsx
<CocoCashuProvider key={sessionKey} manager={manager}>
  <SendScreen id={savedSendId} mintUrl={mintUrl} />
</CocoCashuProvider>
```

Resume with `useSendOperation(id)` inside the new screen. The previous hook’s
selection and command lock end with its mount. Pending commands still settle
for their original callers. Keep operation objects within their original session.

If you already use `useSendOperation`, migrate its [Send screen](../pages/react-hooks.md#usesendoperation)
as follows.

| Previous Send API               | Replacement                                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------------- |
| `currentOperation`              | Render `operation` and switch on `operation.state`.                                           |
| `executeResult`                 | Use the resolved `{ operation, token }` or the persisted `operation.token` on a pending Send. |
| `status` and action `isLoading` | `pending` names the command running on this hook, or is `null`.                               |
| `error` and `isError`           | Catch command rejections. Handle `readError` separately, even with cached data.               |
| Initial-only argument           | Changing the argument's ID selects a new Send without remounting.                             |
| Hook list methods               | Use `manager.ops.send.listPrepared()` and `manager.ops.send.listInFlight()`.                  |

Show a loading indicator for `isLoading`. A missing ID leaves `operation` null
and sets `readError`. Reserve the creation form for an empty selection with
neither loading nor an error. For `init`, `executing` and `rolling_back`, show
progress. After sharing a pending token you can prepare another Send. Execute
or cancel a prepared Send before replacing it, or explicitly clear the
selection with `reset()`. Reset leaves reservations and submitted work intact.

The derived balance surfaces also changed:

- Alpha balance hooks exposed flat numeric balances only
- `useBalances()` and `useTrustedBalance()` now return a structured result with
  `balances.byMint[mintUrl]` and `balances.total`
- Each per-mint value is now a balance snapshot with
  `{ spendable, reserved, total }`
- `useBalanceContext()` follows the same structured `balances` shape
- This is a real return-shape break:
  `const { balance } = useTrustedBalance()` becomes
  `const { balances, refresh } = useTrustedBalance()`
- Code that previously read `balance[mintUrl]` or `balance.total` must now read
  `balances.byMint[mintUrl]?.total` and `balances.total.total`

Example balance-hook migration:

```tsx
// before
const { balance } = useTrustedBalance();
const mintBalance = balance[mintUrl] ?? 0;
const total = balance.total;

// after
const { balances, refresh } = useTrustedBalance();
const mintBalance = balances.byMint[mintUrl]?.total ?? 0;
const spendable = balances.byMint[mintUrl]?.spendable ?? 0;
const total = balances.total.total;
```

Example balance-context migration:

```tsx
// before
const { balance } = useBalanceContext();
const total = balance.total;

// after
const { balances } = useBalanceContext();
const total = balances.total.total;
```

Example send migration:

```tsx
// before
const { prepareSend, executePreparedSend, rollback, status, error } = useSend();

const prepared = await prepareSend(mintUrl, amount, {
  onSuccess: (op) => setPrepared(op),
});

const result = await executePreparedSend(prepared.id);
await rollback(prepared.id);

// after, inside the component
const manager = useManager();
const send = useSendOperation(operationId);

function onSubmit(amount: number) {
  return send.prepare({ mintUrl, amount }).catch(reportActionError);
}

async function onConfirm(memo: string) {
  try {
    const { token } = await send.execute({ memo });
    showToken(manager.wallet.encodeToken(token));
  } catch (error) {
    reportActionError(error);
  }
}

function onCancel() {
  return send.cancel().catch(reportActionError);
}
```

Example receive migration:

```tsx
// before
const { receive, status, error } = useReceive();
await receive(token);

// after
const { prepare, execute, currentOperation, status, error } = useReceiveOperation();
await prepare({ token });
await execute();
```

## Existing wallet data and migrations

`coco-cashu-core` versions before `1.1.2-rc.49` stored standalone BOLT11 quotes
in `coco_cashu_mint_quotes`. Coco v3 preserves those rows and removes both the
startup import and `manager.reconcileLegacyMintQuotes()`. Automatic claiming
skips paid quotes stored only in that table.

If you still have outstanding quotes there, open the same wallet with **Coco v2**
first. For each outstanding quote at a trusted mint, use the v2 APIs below.

1. Verify that `manager.quotes.mint.get({ mintUrl, quoteId })` finds the quote.
2. Check the payment with `manager.quotes.mint.refresh({ mintUrl, quoteId })`.
3. For a paid quote, find the Mint Operation with
   `manager.ops.mint.listByQuote({ mintUrl, quoteId })`. If it is pending, call
   `manager.ops.mint.refresh(operation.id)`. Confirm that the operation reached
   `finalized` before upgrading.

Quotes already in canonical storage and existing Mint Operations need no extra
migration step.

With the maintained adapters, keep the same database location. The adapter runs
schema migrations during initialization.

```ts
const repo = new IndexedDbRepositories({ name: 'coco' });
const manager = await initializeCoco({ repo, seedGetter });
```

## CI, scripts, and workspace filters

If your scripts referenced the old package names, update them too.

```sh
# before
bun run --filter='coco-cashu-core' build

# after
bun run --filter='@cashu/coco-core' build
```

Do the same for any:

- Bun workspace filters
- test scripts
- release scripts
- docs snippets
- monorepo automation

## Release history and versions

The old alpha release history was archived under the repository's `history/`
directory. The `@cashu/*` packages start a new release line, so do not assume
that the latest alpha version number directly maps to the current namespaced
version number.

Upgrade by package name and API surface, not by comparing the old and new
version strings.

## Migration checklist

- Resolve [outstanding alpha BOLT11 quotes](#existing-wallet-data-and-migrations)
  in Coco v2 before opening the wallet with v3
- Replace all `coco-cashu-*` dependencies with `@cashu/*`
- Rewrite imports to the new namespace
- Move adapter-facing imports to `@cashu/coco-core/adapter`
- Move plugin-facing imports to `@cashu/coco-core/plugin`
- For Node, switch from `sqlite3` to `better-sqlite3`
- Reinstall dependencies and regenerate the lockfile
- Replace removed alpha-era manager and `WalletApi` wrappers with
  `manager.ops.*` and `manager.paymentRequests.*`
- Update Bun workspace filters and CI scripts
- Start the app against your existing persisted data and verify balances,
  pending operations, and mint subscriptions
