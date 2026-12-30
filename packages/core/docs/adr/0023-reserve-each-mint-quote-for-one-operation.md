---
status: accepted
---

# Reserve each Mint Quote for one operation

A reusable quote can receive a payment while the Wallet is waiting for an issuance response.
Previously, several prepared plans could compete for the same balance. Choosing a plan meant
ordering those requests and subtracting other claims at several points. A payment observed while
the quote was occupied could also be missed when the current request finished.

Give each Mint Quote one private, durable reservation in the Wallet. The owner is the ID of
the Mint Operation or Batch Mint Operation. A standalone preparation commits its reservation,
output allocation and pending plan together. A batch commits every reservation together with
its executing request. Mint Swap reserves the destination for its exact child and retains
[authority over that child](0020-mint-swap-exclusively-coordinates-its-children.md) while active.

A BOLT12 or on-chain draw must fit the canonical balance at preparation. BOLT11 still allows
preparation for the invoice amount before payment. Recheck a reusable draw before authorizing
execution. If the balance fell below the prepared amount, wait with the original plan intact.
An ambiguous submission also keeps its reservation. Finalization and confirmed failure release
only the matching ID in the settlement transaction, following
[the evidence rule](0018-release-operation-owned-value-only-on-positive-evidence.md).

## Observations and automatic claiming

Quote observations can update accounting throughout a reservation. They cannot acquire,
overwrite or release it. For a free reusable quote, subtract the greater of remote issuance
and finalized local issuance from paid value, flooring the result at zero. Count finalized
batch members as well as standalone draws. This can overestimate the remainder when other
wallets have also claimed value. For example, 50 paid, 20 already issued elsewhere and 30
just finalized locally can look like 20 left. Confirm an apparent remainder with a fresh
observation, then check both the accounting and the local total again at admission.

The Mint Operation Processor resumes an eligible pending owner, waits for recovery or starts
one claim. Committed standalone and batch settlement events trigger a check of each released
quote, including after recovery. Coalesce concurrent notifications. Limit automatic replacement
after a definitive keyset rejection to one attempt per unchanged payment and keyset in a session.
A rejected automatic batch can trigger one standalone reassessment per member. Startup discovery
covers a crash between settlement and publication.

## Upgrade and consequences

Install the reservation column offline. Backfill an executing request only when every quote
exists and no other unfinished request overlaps it. Older versions could return a submitted
request to pending. An empty reservation with outstanding work therefore permits only recovery.
Preserve existing requests, proofs, keys and [allocated positions](0019-never-lower-or-reclaim-allocated-positions.md).

Check saved and restorable standalone outputs even at zero balance. Settle signed requests
first. Keep partial or unavailable evidence unresolved. For replay, prioritize executing
requests, then pending plans by creation time and ID. Adopt the original ID and outputs
atomically. Batches retain [their exact replay rules](0016-model-batch-minting-as-a-standalone-atomic-operation.md).
Each settlement leaves any other outstanding work protected across restart.

A caller choosing each withdrawal amount needs automatic claiming disabled and must finish
one draw before preparing the next. An abandoned plan or an ambiguous batch can hold quotes
indefinitely. Other quotes and new deposits remain independent. The reservation coordinates
one Wallet store. The existing requirement for a single effect-driving session still applies.
