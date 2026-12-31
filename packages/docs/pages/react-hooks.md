# Hooks

Hooks are built on top of the providers and the core `Manager` API. Make sure
your component tree is wrapped with `ManagerProvider` or
`CocoCashuProvider`.

## Operation Hook Contract

Call `prepare(input)` to create an operation or open one by object or ID.
The hook supplies the selected ID to follow-up commands. Each hook runs one
command at a time. `reset()` clears the local selection without cancelling
work or releasing reservations.

Receive, Mint and Melt still use `currentOperation` for the persisted record,
`executeResult` for the execution result and `status`, `error`, `isLoading`
and `isError` for local async state. Their arguments are initial-only. Remount
with a new React `key` to change the operation.

For state-machine details, see [Send Operations](./send-operations.md),
[Receive Operations](./receive-operations.md), [Mint Operations](./mint-operations.md),
and [Melt Operations](./melt-operations.md).

## useSendOperation

A Send screen can start without a selection or follow a route ID. Here the
app supplies the form, confirmation, token delivery and error components.

```tsx
import { useManager, useSendOperation } from '@cashu/coco-react';

function SendScreen({ id, mintUrl }: { id?: string; mintUrl: string }) {
  const manager = useManager();
  const send = useSendOperation(id);
  const { operation, readError, isLoading, pending } = send;
  const busy = pending !== null;

  if (isLoading) return <Loading />;
  if (!operation && readError) return <ReadFailure error={readError} onDismiss={send.reset} />;
  if (!operation) {
    return (
      <AmountForm
        busy={busy}
        onSubmit={(amount) => send.prepare({ mintUrl, amount }).catch(reportActionError)}
      />
    );
  }

  function renderSend(op: NonNullable<typeof operation>) {
    switch (op.state) {
      case 'init':
      case 'executing':
      case 'rolling_back':
        return <InProgress state={op.state} />;
      case 'prepared':
        return (
          <Confirm
            fee={op.fee}
            busy={busy}
            onConfirm={(memo) => send.execute({ memo }).catch(reportActionError)}
            onCancel={() => send.cancel().catch(reportActionError)}
          />
        );
      case 'pending':
        return (
          <PendingSend
            token={op.token && manager.wallet.encodeToken(op.token)}
            busy={busy}
            onReclaim={() => send.reclaim().catch(reportActionError)}
            onDone={send.reset}
          />
        );
      case 'finalized':
      case 'rolled_back':
        return <Done state={op.state} onAgain={send.reset} />;
    }
  }

  return (
    <>
      {readError && <ReadWarning error={readError} />}
      {renderSend(operation)}
    </>
  );
}
```

### Selection and commands

The example displays the token from the pending Send inside the keyed screen.
For immediate delivery, use `const { token } = await send.execute({ memo })`.
If you deliver the token outside the screen, keep that delivery tied to the
session that started the command. Its promise can settle after unmount.

- Changing the argument's ID selects a different Send within the current
  session. A late `prepare()` returns its result to the caller. A reset or a
  change of ID takes precedence, even if you return to the original ID.
- [Changing Coco Sessions](./react-providers.md#switching-coco-sessions)
  requires a provider remount. The new hook inherits no selection or command
  lock. Pass the saved ID to resume. Only supply operation objects from the
  current session. A command that finishes after unmount still settles for
  its caller and can update remaining observers on the original Manager.
- `pending` is the name of the running command on this hook or `null`.
  A second command rejects until the first settles, even if the selection
  changes. `operation.state === 'pending'` means a token is outstanding.
- After sharing a pending token, you can call `prepare()` again. While a Send
  is prepared, execute it, call `cancel()` to release the reserved inputs or
  explicitly deselect it with `reset()`. An unread ID or a read failure also
  blocks replacement until a successful read or reset.
- `execute({ memo })`, `cancel()`, `reclaim()`, `finalize()` and `refresh()`
  act on the selected Send. Only finalize when you know the token was claimed.
  `refresh()` can check the mint and should be an explicit action.

For discovery, get `const manager = useManager()` in your component and call
`await manager.ops.send.listPrepared()` or `await manager.ops.send.listInFlight()`
in an event handler or effect. Pass the chosen record or ID to the hook.

### Reads and failures

Observers of the same ID on the same Manager share `operation` and `readError`.
A higher persistence revision takes precedence over `updatedAt`. A missing
legacy revision counts as zero. A missing ID produces a read error. A failed
reread keeps the last observed record visible until a successful read clears
the error. `isLoading` only describes the first read without a record.

Every command with a known target starts a fresh, passive `get(id)` after it
settles. The caller receives the original result or rejection independently.
For example, a failed reread cannot take away a successful execution's token.
A rejected `reclaim()` can leave the Send in `rolling_back` without a lifecycle
event. Observers see that transition only when a read reveals it. If that
read also fails, treat the cached record as potentially stale.

## useReceiveOperation

Use this to decode, prepare, execute, resume, and cancel receives via
`manager.ops.receive.*`.

```tsx
import { useReceiveOperation } from '@cashu/coco-react';

const { prepare, execute, currentOperation, refresh, cancel } = useReceiveOperation();

const preparedReceive = await prepare({ token });

if (preparedReceive.state === 'prepared') {
  await execute();
}
```

## useMintOperation

Use this for quote-backed mint lifecycles and remote payment checks. Quote
creation, import, lookup, listing, and refresh stay on
`manager.quotes.mint`; the hook binds only to a local mint operation after
`prepare()`.

```tsx
import { useManager, useMintOperation } from '@cashu/coco-react';

const manager = useManager();
const {
  prepare,
  execute,
  checkPayment,
  finalize,
  currentOperation,
  executeResult,
  listPending,
  listInFlight,
} = useMintOperation();

const quote = await manager.quotes.mint.create({
  mintUrl,
  amount: 100,
  method: 'bolt11',
});

const pendingMint = await prepare({ quote, amount: 100 });

if (pendingMint.state === 'pending') {
  await checkPayment();
}
```

`prepare()` binds the hook to a pending mint operation. Import existing quotes
with `manager.quotes.mint.import(...)`, then call `prepare(...)` if the UI is
ready to track redemption as an operation. Keep using
`manager.quotes.mint.refresh(...)` when a component only needs quote-level
state, such as an onchain quote receiving more funds.

## useMeltOperation

Use this for outbound payment flows such as bolt11 melts.

```tsx
import { useManager, useMeltOperation } from '@cashu/coco-react';

const manager = useManager();
const { prepare, execute, refresh, finalize, reclaim, currentOperation } = useMeltOperation();

const quote = await manager.quotes.melt.create({
  mintUrl,
  method: 'bolt11',
  methodData: { invoice },
});

const preparedMelt = await prepare({ quote });

if (preparedMelt.state === 'prepared') {
  await execute();
}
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
