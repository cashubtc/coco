---
status: accepted
---

# Compose Wallet transactions in the owning coordinator

The outermost coordinator decides which Wallet changes must commit together. It composes them
in a single `run()`. Transitions run only through `tx.perform` and never open or commit a
transaction, so the same transition can serve standalone actions and larger atomic workflows.

Transitions and scoped capabilities enforce domain rules. Each Coco Session has one
[transaction runner](../../transactions/CoreTransaction.ts) that owns commit, rollback, retries
and scope lifetime. The runner, scope and transitions stay internal to core.

## Considered Options

- The original domain gateways mirrored every transition and blocked composition across domains.
- Scoped service clones and optional transaction arguments obscured who owned the transaction
  and how long the scope remained valid.
- Separately committed service calls cannot roll back together. Use them only when their changes
  should survive a later failure in the caller.
- Directly callable transitions required separate tracking wrappers for each function.

## Consequences

Use a transition for work that can write and then throw. The runner waits for every `tx.perform`
to settle, including nested calls. A rejection fails the attempt even if the caller catches it,
so return expected outcomes as results.

TypeScript cannot enforce which dependencies a callback captures, and adapters do not uniformly
reject nested transactions. See the [transaction rules](../../../../CODING_STANDARDS.md#transactions).
