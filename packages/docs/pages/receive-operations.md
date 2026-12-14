# Receive Operations

Receive operations turn an encoded Cashu token into proofs stored in the local
wallet. The operation API makes receiving explicit so apps can review decoded
token details, recover after crashes, and avoid duplicate receives.

## API Surface (`coco.ops.receive`)

The canonical API is exposed through `coco.ops.receive`:

- `prepare({ token })` decodes and validates a token, calculates fees, and
  atomically persists inputs with any required witnesses, fees, and deterministic receive outputs
- `execute(operationOrId)` receives the prepared token and saves the new proofs
- `get(operationId)` returns a persisted receive operation
- `listPrepared()` lists receives waiting for user confirmation
- `listInFlight()` lists receives that may need recovery
- `refresh(operationId)` recovers an executing receive and returns the latest
  operation state
- `cancel(operationId, reason?)` rolls back an `init` or `prepared` receive

P2PK spending paths must be available during preparation. Coco can use any eligible original
key or, after locktime expiry, any eligible refund key when that path requires one signature.
Proofs with expired locktime and no refund keys need no signature. See
[Receiving P2PK Tokens](./keyring.md#receiving-p2pk-tokens) for supported conditions and clock
semantics. Execution and recovery preserve the request chosen during preparation.

## Operation States

Receive operations progress through the following states:

| State         | Description                                                      |
| ------------- | ---------------------------------------------------------------- |
| `init`        | Legacy persisted draft; new prepares do not persist this state   |
| `prepared`    | Fees calculated, output data persisted, ready to execute         |
| `executing`   | Receive request is in progress at the mint                       |
| `finalized`   | New proofs were saved locally                                    |
| `rolled_back` | Cancelled before submission, or proven to have issued no outputs |

```
prepared -> executing -> finalized
    |            |
    +------------+-> rolled_back
```

## Lifecycle Actions

| Action                         | Valid input state                  | Resulting state                            | Use when                                                                 |
| ------------------------------ | ---------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| `prepare({ token })`           | none                               | `prepared`                                 | You want to inspect token amount, mint, unit, and fees before receiving. |
| `execute(operationOrId)`       | `prepared`                         | `finalized`                                | The user confirmed the receive and proofs should be saved.               |
| `refresh(operationId)`         | any, actively recovers `executing` | latest stored state                        | You are resuming an operation after a crash or stale UI state.           |
| `cancel(operationId, reason?)` | `init`, `prepared`                 | `rolled_back` or deleted when still `init` | The user abandons the receive before it completes.                       |

## Prepare -> Execute Flow

```ts
const prepared = await coco.ops.receive.prepare({ token });

console.log('Amount:', prepared.amount);
console.log('Mint:', prepared.mintUrl);
console.log('Fee:', prepared.fee);

if (userConfirmed) {
  const finalized = await coco.ops.receive.execute(prepared.id);
  console.log('Received:', finalized.amount);
} else {
  await coco.ops.receive.cancel(prepared.id, 'User cancelled receive');
}
```

## Recovery

Startup repair and both modes of `coco.reconcile()` link interrupted incoming payment request
attempts to their children, run one Receive sweep shared with standalone Receives, then update
the attempts from the results. Startup reactivates incoming transports once after repair.
Live reconciliation skips activation. The scoped `coco.paymentRequests.incoming.recovery.run()`
call still includes it.

For standalone Receives, repair removes stale `init` operations, leaves `prepared` operations for
user decision and tries to complete or roll back `executing` operations based on mint state.

Preparation commits the operation together with its output allocation. Finalization commits issued
proofs with the operation state. Cancelling a prepared operation does not reuse its allocated
counter positions.

A timeout or pending/unknown mint error can leave an operation `executing`. Reuse its operation ID
with `refresh`; starting another Receive does not resolve the original request. Recovery replays
persisted inputs and outputs without loading the seed or signing keys. When inputs are spent,
Restore must establish what happened to those exact outputs. Partial or malformed evidence keeps
the operation recoverable. Outputs already spent by a later operation are not credited again.

Use `refresh(operationId)` for explicit recovery UI:

```ts
const operation = await coco.ops.receive.refresh(operationId);

if (operation.state === 'finalized') {
  console.log('Receive completed');
}

if (operation.state === 'rolled_back') {
  console.log('Receive rolled back:', operation.error);
}
```

## Events

Events describe committed state. A listener failure does not undo a successful Receive. Delivery
remains best effort across process crashes.

```ts
coco.on('receive-op:prepared', ({ operationId, operation }) => {
  console.log('Receive prepared', operationId, operation.amount);
});

coco.on('receive-op:finalized', ({ operationId, operation }) => {
  console.log('Receive finalized', operationId, operation.amount);
});

coco.on('receive-op:rolled-back', ({ operationId, operation }) => {
  console.log('Receive rolled back', operationId, operation.error);
});
```
