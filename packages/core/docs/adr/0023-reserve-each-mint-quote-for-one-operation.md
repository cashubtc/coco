---
status: accepted
---

# Reserve each Mint Quote for one operation

A reusable quote can receive a payment while the Wallet is waiting for an issuance response.
Previously, several prepared plans could compete for the same balance. Choosing a plan meant
ordering those requests and subtracting other claims at several points. A payment observed while
the quote was occupied could also be missed when the current request finished.

Derive the reservation from persisted operations. A pending or executing Mint Operation
holds its whole quote. An executing Batch Mint Operation holds every member, including
partial draws. The Mint Quote row stores only quote data. Mint Swap prepares the destination
for its exact child and retains
[authority over that child](0020-mint-swap-exclusively-coordinates-its-children.md) while active.

Read both operation repositories, check each quote, allocate outputs and save the request
in one Wallet transaction. The transaction must serialize conflicting admissions or reject
one with `RepositoryTransactionConflictError`. Two writers can both observe a free quote and
insert different rows, even in different tables. An adapter that provides only snapshot
isolation must also serialize access to the affected quotes.

A BOLT12 or on-chain draw must fit the canonical balance at preparation. BOLT11 still allows
preparation for the invoice amount before payment. Recheck a reusable draw before authorizing
execution. If the balance fell below the prepared amount, wait with the original plan intact.
An ambiguous submission also keeps its reservation. The transition to finalized or failed
releases the quote in the settlement transaction, following
[the evidence rule](0018-release-operation-owned-value-only-on-positive-evidence.md).

## Observations and automatic claiming

Quote observations can update accounting throughout a reservation. They cannot acquire,
overwrite or release it. For a free reusable quote, subtract the greater of remote issuance
and finalized local issuance from paid value, flooring the result at zero. Count finalized
batch members as well as standalone draws. This can overestimate the remainder when other
wallets have also claimed value. For example, 50 paid, 20 already issued elsewhere and 30
just finalized locally can look like 20 left. Confirm an apparent remainder with a fresh
observation, then check both the accounting and the local total again at admission.

Require verified accounting before choosing a new reusable draw, even when local
finalized issuance is zero. Restored proofs can exist without corresponding operations.
Reuse verification for less than 30 seconds of elapsed time in one Coco Session, keyed by
normalized mint URL and quote ID. The stored quote must still match the verified identity
and counters. The Wallet transaction checks those facts, local totals and ownership again
before Output Allocation. Standalone execution still checks the mint independently.

A valid creation response or an attributable HTTP check can verify the quote, including
an unchanged reply. A WebSocket notification can renew verification when it advances
accounting after such a check. On settlement or archive recovery, invalidate every
affected quote before publishing events. Require a new HTTP observation initiated after
invalidation because delayed notifications and earlier requests can describe the old
balance. A successful post-Restore refresh counts. Keep verification time in memory and
leave local and remote quote timestamps unchanged by verification alone.

If required verification fails, defer automatic claiming or reject the manual request
before allocating outputs. The window limits repeated polling. Another wallet can still
issue value during it.

The Mint Operation Processor resumes an eligible pending owner, waits for recovery or starts
one claim. Committed standalone and batch settlement events trigger a check of each released
quote, including after recovery. Coalesce concurrent notifications. Limit automatic replacement
after a definitive keyset rejection to one attempt per unchanged payment and keyset in a session.
A rejected automatic batch can trigger one standalone reassessment per member. Startup discovery
covers a crash between settlement and publication.

## Upgrade and consequences

Classify pending and executing requests offline, before changing any of them. Preserve each
uncontested request with its ID and outputs, even if a canonical row is missing. Older releases
could return a submitted draw to pending. Move a lone legacy pending reusable draw to executing
so ordinary recovery checks its saved and restorable outputs even at zero balance. Pending
BOLT11 requests can continue waiting for payment.

When several requests share a quote, archive their output sets and remove their operations
and batch members in the same upgrade transaction. Keep a batch whole
even if only one member overlaps. Preserve the exact destination child referenced by a Mint
Swap. Keep terminal history, canonical quotes, proofs, keys and
[allocated positions](0019-never-lower-or-reclaim-allocated-positions.md). Retired IDs disappear
from operation history. This removes the need to order old requests or arbitrate between them
during ordinary issuance.

At startup, before automatic claiming, check each archived set with NUT-09 Restore for trusted
mints. Import a complete set of unspent proofs and delete its entry in one transaction. Delete
an entry on a well-formed empty response too. Leave incomplete, invalid or unavailable results
for the next startup. Archived outputs never authorize issuance or reserve a quote. Refresh the
affected quotes so new draws can use the remaining balance without relying on retired history.

This is a one-time exception to [the evidence rule](0018-release-operation-owned-value-only-on-positive-evidence.md)
and [exact batch replay](0016-model-batch-minting-as-a-standalone-atomic-operation.md). An empty
Restore can precede a late signature. We accept losing targeted recovery in that window. A
separate Wallet Restore may find the proof. Normal pending and executing requests retain their
existing recovery guarantees.

A caller choosing each withdrawal amount needs automatic claiming disabled and must finish
one draw before preparing the next. An abandoned plan or an ambiguous batch can hold quotes
indefinitely. Other quotes and new deposits remain independent. The reservation coordinates
one Wallet store. The existing requirement for a single effect-driving session still applies.
