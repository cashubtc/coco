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

```tsx
import {
  CocoCashuProvider,
  localStorageSeedGetter,
  useManager,
  useSendOperation,
} from '@cashu/coco-react';

const seedGetter = localStorageSeedGetter();

function SendButton({ id }: { id?: string }) {
  const manager = useManager();
  const send = useSendOperation(id);
  const { operation, pending, isLoading, readError } = send;
  const busy = pending !== null;

  if (isLoading) return <p>Loading Send…</p>;
  if (readError) {
    return (
      <>
        <p role="alert">{readError.message}</p>
        {operation ? (
          <>
            <p>Last known state was {operation.state}. It may be stale.</p>
            <button disabled={busy} onClick={() => send.refresh().catch(reportActionError)}>
              Check Send
            </button>
          </>
        ) : (
          <button onClick={send.reset}>Dismiss failed selection</button>
        )}
      </>
    );
  }
  if (!operation) {
    return (
      <button
        disabled={busy}
        onClick={() =>
          send.prepare({ mintUrl: 'https://mint.example', amount: 100 }).catch(reportActionError)
        }
      >
        Prepare send
      </button>
    );
  }

  switch (operation.state) {
    case 'prepared':
      return (
        <button
          disabled={busy}
          onClick={() => send.execute({ memo: 'Lunch' }).catch(reportActionError)}
        >
          Confirm send (fee {operation.fee.toString()} {operation.unit})
        </button>
      );
    case 'pending':
      return operation.token ? (
        <TokenToShare value={manager.wallet.encodeToken(operation.token)} onDone={send.reset} />
      ) : (
        <p>Token unavailable</p>
      );
    case 'init':
    case 'executing':
    case 'rolling_back':
      return <p>Send in progress ({operation.state})</p>;
    case 'finalized':
    case 'rolled_back':
      return <button onClick={send.reset}>New send</button>;
  }
}

export function App() {
  return (
    <CocoCashuProvider
      config={{ repo, seedGetter }}
      fallback={<div>Loading wallet...</div>}
      errorFallback={<div>Wallet failed to load.</div>}
    >
      <SendButton />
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

## One Manager per mount

`CocoCashuProvider` uses the initial `config` and disposes the Manager it creates.
If your app supplies a Manager, the app owns its disposal. Give each Coco Session
a stable key, such as a counter incremented when you open a session.

```tsx
<CocoCashuProvider key={sessionKey} manager={manager}>
  <SendButton id={savedSendId} />
</CocoCashuProvider>
```

Replacing the Manager in place or switching between `manager` and `config`
throws. Remount with a new key even when reopening the same Wallet.
`ManagerProvider` and custom providers using `ManagerCtx` follow the same
one-Manager rule. A remount resets the UI. It neither cancels submitted work
nor waits for disposal.

To resume a Send, pass its ID from the selected Wallet. An operation object
seeds the hook immediately, so only supply objects from the current session.

## Following a Send

The example uses your app's `reportActionError` and `TokenToShare`. Catch command
failures where you start the command. For immediate delivery, use
`const { token } = await send.execute({ memo })`. On resume, read the token
from the pending `operation`. A failed storage read never changes the command's
result. `readError` can accompany a cached record, and `isLoading` only covers
the first read when no record is available.

Pass an ID or operation to `useSendOperation` to resume. Changing the argument's
ID selects another Send. Observers of one ID on the same Manager share
`operation` and `readError`. Each hook runs one command at a time and shows its
name in `pending` until settlement, even across `reset()` or a change of ID.
A new mount starts with its own selection and command lock.

After sharing the token you can prepare another Send directly. A prepared Send
must first be executed, cancelled or explicitly deselected with `reset()`.
An unread or failed selection also requires a successful read or reset.
Reset only clears this hook's selection. Use `cancel()` to release reservations
on a prepared Send.

For lists, call `const manager = useManager()` at the top of the component and
use `manager.ops.send.listPrepared()` or `manager.ops.send.listInFlight()` in an
event handler or effect.

Receive, Mint and Melt still use `currentOperation`, `executeResult` and local
action status. Their arguments are initial-only. Remount with a new React `key`
to switch operations.

See the [hooks guide](https://cashubtc.github.io/coco/pages/react-hooks) for more examples.
