# @cashu/coco-react

React hooks and providers for integrating a Coco `Manager` into React
applications.

The package exports the `CocoCashuProvider` convenience wrapper, which can
initialize Coco from config or accept an existing manager, the underlying
providers, operation-oriented hooks such as `useSendOperation`,
`useReceiveOperation`, `useMintOperation`, and `useMeltOperation`, plus
derived-data hooks such as `usePaginatedHistory`, `useBalances`, and
`useTrustedBalance`.

## Install

```bash
npm install @cashu/coco-react @cashu/coco-core react
```

`react` is a peer dependency. The current package peer range targets React 19.

## Usage

This example assumes a funded test Wallet. Pass its repository and mint URL,
and supply an optional Send ID to resume a transfer. Use `reportError` for
diagnostics and `actionError` for the inline message.

```tsx
import type { CocoConfig } from '@cashu/coco-core';
import { CocoCashuProvider, localStorageSeedGetter, useSendOperation } from '@cashu/coco-react';

const seedGetter = localStorageSeedGetter();

type SendProps = {
  mintUrl: string;
  id?: string;
  reportError: (error: unknown) => void;
};

function SendButton({ mintUrl, id, reportError }: SendProps) {
  const { operation, isLoading, readError, actionError, pending, prepare, execute, refresh } =
    useSendOperation(id);

  if (isLoading) return <p>Loading Send…</p>;
  if (readError && !operation) return <p role="alert">Could not load this Send.</p>;
  if (!operation) {
    return (
      <>
        {actionError && <p role="alert">Could not prepare this Send.</p>}
        <button
          disabled={pending !== null}
          onClick={() => prepare({ mintUrl, amount: 100 }).catch(reportError)}
        >
          Prepare 100 sat
        </button>
      </>
    );
  }

  return (
    <>
      {actionError && (
        <p role="alert">Could not confirm the result. Check this Send before retrying.</p>
      )}
      {readError && (
        <p role="alert">
          Showing the last known state.{' '}
          <button disabled={pending !== null} onClick={() => refresh().catch(reportError)}>
            Refresh
          </button>
        </p>
      )}
      {operation.state === 'prepared' ? (
        <button
          disabled={pending !== null || readError !== null}
          onClick={() => execute({ memo: 'Lunch' }).catch(reportError)}
        >
          Confirm {operation.amount.toString()} {operation.unit}
        </button>
      ) : (
        <p>Send is {operation.state}</p>
      )}
    </>
  );
}

export function App({ repo, ...props }: SendProps & { repo: CocoConfig['repo'] }) {
  return (
    <CocoCashuProvider
      config={{ repo, seedGetter }}
      fallback={<div>Loading wallet...</div>}
      errorFallback={<div>Wallet failed to load.</div>}
    >
      <SendButton {...props} />
    </CocoCashuProvider>
  );
}
```

`localStorageSeedGetter()` stores a generated browser seed under
`COCO_REACT_SEED` by default. Pass `localStorageSeedGetter({ storageKey })` to
use a different localStorage key. The helper requires the Web Locks API so seed
initialization is serialized across same-origin browser contexts. Call it from a
secure browser context (HTTPS or localhost), and provide another `seedGetter` in
environments without `window.navigator.locks`.

> [!WARNING]
> `localStorageSeedGetter()` is an opt-in convenience helper for development, demos, or
> applications that accept localStorage's security model. Any JavaScript running on the same
> origin can read or replace the Wallet Seed. Do not use it for Wallets that hold real funds. For
> production, provide a `seedGetter` backed by storage appropriate for your application's threat
> model.

If your app supplies an initialized Manager, the app must dispose it.
`CocoCashuProvider` disposes only Managers it creates from `config`.

```tsx
<CocoCashuProvider manager={manager}>
  <SendButton mintUrl={mintUrl} id={selectedSendId} reportError={reportError} />
</CocoCashuProvider>
```

Passing a different Manager to `ManagerProvider` or `CocoCashuProvider`
remounts its children. The `config` prop is initial-only. Use a new React
`key` to initialize from a different config.

## Following an operation

The four operation hooks accept an ID or operation object. Change the ID to
follow another operation in place. Omit the argument to start unbound.
`prepare(input)` creates and selects a new operation, even when another is selected.
`reset()` clears the local selection. Submitted commands continue and
persisted operations stay in the Wallet.

Observers of the same operation on one Manager share `operation`. For Send,
`await execute({ memo })` returns `{ operation, token }`. To resume delivery,
check for `operation.state === 'pending'` and an available `operation.token`.

Use `isLoading` and `readError` for shared reads. Each hook tracks its own
running command in `pending` and its failure in `actionError`. Starting a
command, calling `reset()` or changing the ID clears `actionError`. A late
failure from a previous selection cannot appear on the new one. Even when
you show the error inline, handle the rejected promise with `.catch(handler)` or
`try/catch`.

Use `useManager().ops` to list operations or find them by quote.

See the [hook guide and migration table](https://cashubtc.github.io/coco/pages/react-hooks#migrating-operation-hooks).
