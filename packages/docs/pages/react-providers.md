# Providers and Contexts

All hooks in `@cashu/coco-react` depend on React context providers. You can use
the `CocoCashuProvider` convenience wrapper or compose providers individually.

## CocoCashuProvider

Initializes Coco from config on initial mount, then wraps `ManagerProvider`,
`MintProvider`, and `BalanceProvider` in the correct order. Pass `fallback` for
the loading state and `errorFallback` for initialization failures.

```tsx
import { CocoCashuProvider } from '@cashu/coco-react';

<CocoCashuProvider
  config={{ repo, seedGetter }}
  fallback={<Spinner />}
  errorFallback={(error) => <InitError error={error} />}
>
  {children}
</CocoCashuProvider>;
```

The provider uses the initial `config`. Passing a new inline config object on
rerender leaves the session running. The provider disposes the Manager it creates
on unmount, including when initialization finishes after unmount.

### Switching Coco Sessions

One provider mount supplies one Manager. Replacing it in place or switching
between `manager` and `config` throws. Remount with a new React key to change
the Manager, the initial config or who owns the session.

If the app owns the session, keep `sessionKey` stable while that Manager is in
use. Increment it whenever the app opens a new session, even for the same Wallet.

```tsx
<CocoCashuProvider key={sessionKey} manager={manager}>
  <SendScreen id={savedSendId} mintUrl={mintUrl} />
</CocoCashuProvider>
```

Inside `SendScreen`, call `useSendOperation(id)` to read the saved Send from this
Wallet. Without an ID the new hook starts unbound. An operation object seeds
the hook immediately, so only use objects obtained in the current session.

Changing the key resets the React subtree. It does not cancel submitted commands
or wait for asynchronous disposal. If the app supplies a Manager, it must
coordinate outstanding work and call `await manager.dispose()` itself. Use this
mode when you need to await teardown before reopening the same Wallet store.

## ManagerProvider and ManagerGate

`ManagerProvider` exposes an already initialized `Manager` instance. It is the
low-level provider for custom provider composition and tests. `ManagerGate` is a
helper that only renders children when the manager is ready. The four operation
hooks only require `ManagerProvider`. `MintProvider` and `BalanceProvider` are
for derived-data hooks and require `ManagerProvider` to be above them in the
tree.

```tsx
import { ManagerProvider, ManagerGate, useManagerContext } from '@cashu/coco-react';

<ManagerProvider manager={manager}>
  <ManagerGate fallback={<Spinner />}>
    <Wallet />
  </ManagerGate>
</ManagerProvider>;

const { manager, ready, error, waitUntilReady } = useManagerContext();
```

`ManagerProvider` also requires a new key for a different Manager and leaves
disposal to the app. Use `useManager()` when the component requires a ready
Manager. It throws if the Manager is unavailable.

If you provide `ManagerCtx` directly, you can start with `manager: null` while
initializing. Once a Manager is available, keep its identity stable. Coco hooks
reject replacing or clearing that Manager on a mounted consumer. Remount the
custom provider to start a new session.

## MintProvider

Tracks all mints and trusted mints, and refreshes automatically on
`mint:added` and `mint:updated` events.

```tsx
import { MintProvider, useMints, useTrustedMints } from '@cashu/coco-react';

<MintProvider>
  <MintList />
</MintProvider>;

const { mints, trustedMints, addNewMint, trustMint, untrustMint, isTrustedMint } = useMints();
const { mints: trusted, trustMint: trust, untrustMint: untrust } = useTrustedMints();
```

## BalanceProvider

Tracks structured total and per-mint balances. It refreshes automatically on
`proofs:saved`, `proofs:state-changed`, `proofs:reserved`, and
`proofs:released` events.

```tsx
import { BalanceProvider, useBalanceContext } from '@cashu/coco-react';

<BalanceProvider>
  <BalanceWidget />
</BalanceProvider>;

const { balances } = useBalanceContext();
```

`useBalanceContext()` returns a `balances` object with:

- `byMint`: `{ [mintUrl]: { spendable, reserved, total } }`
- `total`: `{ spendable, reserved, total }`
