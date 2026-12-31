# React Overview

The `@cashu/coco-react` package provides React providers and hooks around a
Coco `Manager` so UI code can access balance, mints, history, and
operation-oriented send, receive, mint, and melt flows.

The canonical lifecycle surface lives under `manager.ops.*` in core. The React
package mirrors that model directly with:

- `useSendOperation()`
- `useReceiveOperation()`
- `useMintOperation()`
- `useMeltOperation()`

Each hook can prepare an operation or open an existing one by object or ID.
Follow-up commands target that operation. Lifecycle events keep observers
up to date. Reserve `refresh()` for explicit checks, since it can contact the mint.

[`useSendOperation`](./react-hooks.md#usesendoperation) follows changes to the
argument's ID. Render `operation`, use `pending` for the command running on
this hook and catch command rejections at the call site. `isLoading` covers
the initial read. `readError` can accompany a cached record. Use the token
returned by `execute({ memo })` or the pending operation's persisted token.

Receive, Mint and Melt still expose `currentOperation`, `executeResult`,
`status`, `error`, `isLoading` and `isError`. Their arguments are initial-only.
Remount these hooks with a new React `key` to change operations.

## Installation

```sh
npm i @cashu/coco-react @cashu/coco-core
```

`react` is a peer dependency. Make sure your app is using React 19.

## Setup

Pass the same config accepted by `initializeCoco()` to `CocoCashuProvider`. The
provider initializes the manager on initial mount and renders `fallback` until
the manager is ready.

```tsx
import { CocoCashuProvider } from '@cashu/coco-react';

export function App() {
  return (
    <CocoCashuProvider
      config={{ repo, seedGetter }}
      fallback={<div>Loading wallet...</div>}
      errorFallback={<div>Failed</div>}
    >
      <Wallet />
    </CocoCashuProvider>
  );
}
```

`CocoCashuProvider` is a convenience wrapper that composes `ManagerProvider`,
`MintProvider`, and `BalanceProvider`.

The `config` prop is initial-only. If you need to rebuild Coco with a different
configuration, remount `CocoCashuProvider` with a new React `key`.

If your app owns the Manager, pass it with a key that identifies the Coco Session.

```tsx
<CocoCashuProvider key={sessionKey} manager={manager}>
  <Wallet />
</CocoCashuProvider>
```

The Manager and ownership mode stay fixed for a mount. When
[switching sessions](./react-providers.md#switching-coco-sessions), use a new
key and resume operations by ID. The app disposes a Manager it supplies.

For operation hooks, `ManagerProvider` is the only required context. The mint
and balance providers are only needed for derived-data hooks such as
`useBalances()`, `useTrustedBalance()`, and `useMints()`.
