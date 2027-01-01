# React Overview

The `@cashu/coco-react` package provides React providers and hooks around a
Coco `Manager` so UI code can access balance, mints, history, and
operation-oriented send, receive, mint, and melt flows.

Use `useSendOperation`, `useReceiveOperation`, `useMintOperation` or
`useMeltOperation` to follow one operation. Pass an ID to resume persisted
work. When a user chooses another operation, pass its ID to the same hook.

```tsx
import { useSendOperation } from '@cashu/coco-react';

export function SendStatus({ id }: { id: string }) {
  const { operation, isLoading, readError } = useSendOperation(id);
  if (isLoading) return <p>Loading Send…</p>;
  if (!operation) return <p>Could not load this Send.</p>;

  return (
    <p>
      {operation.state}
      {readError && ' (last known state)'}
    </p>
  );
}
```

To start a new flow, omit the ID and call `prepare(input)` from an event
handler. The hook selects the new operation. Other components observing the
same operation see lifecycle updates automatically. Each hook reports its own
running command in `pending` and any failure for the current selection in
`actionError`. Catch the returned promise's rejection even when you show
the error inline.

See the [hook guide](./react-hooks.md) for all four workflows and the
[migration table](./react-hooks.md#migrating-operation-hooks) for breaking changes.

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

The provider disposes the Manager it creates. It reads `config` only on mount.
Use a new React `key` to initialize with a different configuration.

If your app supplies the Manager, the app is responsible for disposal.

```tsx
<CocoCashuProvider manager={manager}>
  <Wallet />
</CocoCashuProvider>
```

Both `CocoCashuProvider` and `ManagerProvider` preserve child state while the
Manager stays the same. Passing a different Manager remounts all children
under its Coco Session. Pass only IDs that belong to that Wallet.

Operation hooks require only `ManagerProvider`. See [Providers and Contexts](./react-providers.md)
for custom provider composition.
