# Hooks

Use the operation hooks inside [ManagerProvider or CocoCashuProvider](./react-providers.md).
Each hook follows one Send, Receive, Mint or Melt. For existing apps, see
[Migrating operation hooks](#migrating-operation-hooks).

## Operation Hook Contract

Pass an ID to load a persisted operation or an operation object to show a
record immediately. Change the ID to switch operations in place. Omit the
argument to start without a selection.

| Field            | When to use it                                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `operation`      | Render the latest observed record. It is `null` until a record is available.                                            |
| `isLoading`      | Show a spinner during the first read of a selected ID when there is no record yet.                                      |
| `readError`      | Report a failed read, including an initially missing ID. A successful read, newer record or selection change clears it. |
| `actionError`    | Show a command failure for this hook's current selection, even if `prepare()` failed before selecting a record.         |
| `pending`        | Disable conflicting controls while this hook runs a command. Its value is the command name or `null`.                   |
| `prepare(input)` | Create and select a new operation. Your UI decides when to offer this, even if an operation is already selected.        |
| `reset()`        | Clear this hook's selection, errors and pending state. The persisted operation remains in the Wallet.                   |

Follow-up commands use the selected ID automatically. While a command runs,
a second call on the same hook and selection rejects without changing
`pending` or `actionError`. Changing the ID or calling `reset()` lets you
start a new command immediately. Work already submitted still settles for
the caller and updates observers of the original ID. A late `prepare()`
result cannot replace the new selection.

### Reads and command errors

Use `actionError` (`Error | null`) for inline feedback. Only the hook that
started the command sees the failure. Starting another command, calling
`reset()`, changing the ID or replacing the Manager clears it. If you switch
from Send A to Send B before A's `execute()` rejects, B's `actionError`
stays unchanged.

The promise still rejects with the original value, even if the hook converts
it to an `Error` for display. Handle the rejection with `try/catch` or
`.catch(handler)`. If `actionError` handles all feedback, use `.catch(() => {})`
to avoid an unhandled rejection.

A command that returns an operation publishes it immediately. After a bound
command rejects or returns no operation, the hook reads the local record
with `manager.ops.<kind>.get(id)`.
This includes `cancel()`, `reclaim()`, Send and Melt `finalize()`, and Mint
`checkPayment()`. Mint `finalize()` returns the operation directly.

The command settles independently of that read. If the read fails, observers
keep the last record and receive a shared `readError`. If both the command
and the read fail, the initiating hook exposes both errors. Use `refresh()`
for an explicit check or recovery action. Depending on the state, it can
contact the mint and advance the operation.

### Shared observation

Components following the same kind and ID on one Manager share the record
and lifecycle updates. Concurrent observers join an initial read in progress.
The first observer reads the local record when it subscribes, even if a
supplied operation is already visible. This picks up changes that happened
before the subscription or while React had the last observer hidden.
The visible record stays in place during this read.

Each hook owns its selection, `pending` and `actionError`. For example,
`pending === 'execute'` means this hook is running `execute()`. A Send may remain in
`operation.state === 'pending'` long after that command returns.

Resetting or unmounting one observer leaves the rest subscribed. Replacing
the Manager remounts the provider subtree. Resume work by passing an ID
that belongs to the active Wallet.

The hooks apply lifecycle event records directly. Send and Receive compare
`revision` first (zero for older records without it), then `updatedAt`. Mint
and Melt accept records with an equal or later `updatedAt`, so a timestamp
tie cannot establish which transition happened last.

Core emits no event when Send, Receive or Melt enters `executing`, or when
Send enters `rolling_back`. Other observers may only see the change after the
command settles. For example, a rejected Send reclaim can leave the Send in
`rolling_back`. Check the observed state before offering another action.

## useSendOperation

Call `send.prepare({ mintUrl, amount: 100 })` to prepare a new Send. To
review or resume an existing [Send](./send-operations.md), pass its ID.
`execute({ memo })` returns `{ operation, token }`. After a reload, use the
persisted token on a pending Send for delivery.

```tsx
import { useManager, useSendOperation } from '@cashu/coco-react';

type SendReviewProps = {
  id: string;
  deliver: (encodedToken: string) => void;
};

export function SendReview({ id, deliver }: SendReviewProps) {
  const manager = useManager();
  const send = useSendOperation(id);
  const { operation, isLoading, readError, actionError, pending } = send;

  if (isLoading) return <p>Loading Send…</p>;
  if (!operation) return <p>{readError ? 'Could not load this Send.' : 'No Send selected.'}</p>;

  const token = operation.state === 'pending' && operation.token;
  const disabled = pending !== null || readError !== null;
  return (
    <>
      <p>Send is {operation.state}</p>
      {actionError && (
        <p role="alert">Could not confirm the result. Check this Send before retrying.</p>
      )}
      {readError && (
        <p role="alert">
          Showing the last known state.{' '}
          <button disabled={pending !== null} onClick={() => send.refresh().catch(() => {})}>
            Refresh
          </button>
        </p>
      )}
      {operation.state === 'prepared' && (
        <button disabled={disabled} onClick={() => send.execute({ memo: 'Lunch' }).catch(() => {})}>
          Confirm {operation.amount.toString()} {operation.unit}
        </button>
      )}
      {token && (
        <button disabled={disabled} onClick={() => deliver(manager.wallet.encodeToken(token))}>
          Share token
        </button>
      )}
    </>
  );
}
```

Use `cancel()` for a prepared Send, `reclaim()` to try to recover a pending
Send, and `finalize()` when you know the recipient has claimed it.

## useReceiveOperation

Use `prepare({ token })` to inspect a [Receive](./receive-operations.md) before
accepting it. Both an encoded token and a decoded token are valid. In a component,
wire the following handlers to separate user actions and handle their promises.
The reason passed to `cancel(reason)` is optional.

```tsx
const receive = useReceiveOperation();

const review = (token: string) => receive.prepare({ token });
const accept = () => receive.execute();
const decline = () => receive.cancel('Declined by recipient');
```

Cancelling a Receive in `init` deletes its row. Once the read confirms
deletion, every observer shows `operation: null`, `isLoading: false` and
`readError: null`. Opening a missing ID from scratch still reports a read error.

## useMintOperation

Create or import a quote with `manager.quotes.mint`, then prepare a pending
[Mint Operation](./mint-operations.md). In a component, this handler returns
the BOLT11 invoice to display for payment.

```tsx
const manager = useManager();
const mint = useMintOperation();

async function requestInvoice(mintUrl: string) {
  const quote = await manager.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 100 });
  await mint.prepare({ quote, amount: 100 });
  return quote.request;
}
```

`mint.checkPayment()` checks a pending Mint Operation and can trigger
redemption. `mint.execute()` and `mint.finalize()` return the updated
operation. For the quote alone, use `manager.quotes.mint.refresh({ mintUrl, quoteId })`.

## useMeltOperation

Prepare a [Melt Operation](./melt-operations.md) for review in a component. Call
`melt.execute()` only after the user confirms the payment.

```tsx
const manager = useManager();
const melt = useMeltOperation();

async function reviewInvoice(mintUrl: string, invoice: string) {
  const quote = await manager.quotes.melt.create({
    mintUrl,
    method: 'bolt11',
    methodData: { invoice },
  });
  return melt.prepare({ quote });
}
```

`melt.cancel(reason)` cancels a prepared Melt. `melt.reclaim(reason)` attempts
to roll back a pending Melt when safe. Both reasons are optional strings.
Use `melt.refresh()` to check settlement or `melt.finalize()` when ready to finalize.

## Migrating operation hooks

Apply these changes to all four hooks. The persisted records need no migration.

| Previous API                          | Replacement                                                                            |
| ------------------------------------- | -------------------------------------------------------------------------------------- |
| `currentOperation`                    | `operation`                                                                            |
| `executeResult`                       | Use the resolved value of `execute()` or render `operation`.                           |
| `isError`, `error`                    | Use `actionError` for command failures and `readError` for read failures.              |
| `status`, `isLoading` during commands | Use `pending !== null` or check a specific name such as `pending === 'execute'`.       |
| React `key` to change operation       | Change the hook argument's ID. A new Manager remounts the whole subtree automatically. |
| `reset()` before preparing again      | Optional. A successful `prepare()` selects the new operation.                          |
| List and quote helpers                | Call the corresponding Manager methods below.                                          |

Replace `.catch(setError)` for inline messages with `actionError` so a late
rejection cannot put an old operation's error on the current one. Keep a
rejection handler on the promise.

Get `const manager = useManager()` at the top of the component and run these
queries in a handler or effect.

| Query                   | Manager API                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| Prepared operations     | `manager.ops.send.listPrepared()`, `manager.ops.receive.listPrepared()`, `manager.ops.melt.listPrepared()` |
| In-flight operations    | `manager.ops.<kind>.listInFlight()` for any of the four kinds                                              |
| Pending Mint Operations | `manager.ops.mint.listPending()`                                                                           |
| Operations for a quote  | `manager.ops.mint.listByQuote({ mintUrl, quoteId })`, `manager.ops.melt.listByQuote({ mintUrl, quoteId })` |
| Single Melt for a quote | `manager.ops.melt.getByQuote({ mintUrl, quoteId })`                                                        |

These queries return snapshots. Pass a selected result's ID to the hook to
follow it.

For TypeScript, replace the old `OperationHookResult<TOperation, TExecuteResult>`
with the result type for the hook you use, such as `UseSendOperationResult`.
Use its `pending` field in place of `OperationHookStatus` for command names.
Derive list and quote types from the Manager methods in place of the removed
hook query aliases.

```ts
import type { Manager } from '@cashu/coco-core';
import type { UseSendOperationResult } from '@cashu/coco-react';

type SendPending = UseSendOperationResult['pending'];
type ListByQuote = Manager['ops']['mint']['listByQuote'];
type MintLookup = Parameters<ListByQuote>[0];
type MintMatches = Awaited<ReturnType<ListByQuote>>;
```

## Derived-data Hooks

The existing derived-data hooks remain available for balance and history views.

```tsx
import { useBalances, usePaginatedHistory, useTrustedBalance } from '@cashu/coco-react';

const { balances, refresh: refreshBalances } = useBalances();
const {
  history,
  loadMore,
  goToPage,
  refresh: refreshHistory,
  hasMore,
  isFetching,
} = usePaginatedHistory(50);
const { balances: trustedBalances } = useTrustedBalance();
```

`useBalances()` returns the full wallet snapshot:

- `balances.byMint[mintUrl].spendable`
- `balances.byMint[mintUrl].reserved`
- `balances.byMint[mintUrl].total`
- `balances.total`

`useTrustedBalance()` applies the same structured shape, filtered to trusted
mints only.
