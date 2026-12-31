# Coco Cashu

Coco Cashu models a seed-rooted Cashu wallet that interacts with one or more mints.
This language keeps durable wallet identity separate from runtime sessions and mint-scoped work.

## Language

**Wallet**:
A user's durable Cashu holding context, identified by seed-derived secrets that can be proven against mints. A wallet can have incomplete local state; previous activity may require restore before its proofs are usable again.
_Avoid_: Manager, SDK wallet, account

**Wallet Seed**:
The secret root from which a wallet's deterministic Cashu secrets are derived.
_Avoid_: Account, private key

**Wallet Recovery Material**:
A human-portable secret representation from which a Wallet Seed can be reconstructed. Cocod
currently represents it as a BIP39 mnemonic.
_Avoid_: Wallet Seed, passphrase, Client Credential

**Wallet Import**:
Initializing a Wallet from existing Wallet Recovery Material. Wallet Import establishes the Wallet
before Coco Restore reconstructs its proofs.
_Avoid_: Restore, new Wallet creation

**Coco Session**:
A running Coco instance through which an application uses a wallet. Ending a session does not end the wallet; starting again with the same wallet inputs creates a new session for the same wallet.
_Avoid_: Wallet instance, app instance

**Wallet Instance**:
A transient mint-and-unit-scoped view of a wallet used for a specific mint interaction. It is not the wallet's identity.
_Avoid_: Wallet, account

**Known Mint**:
A mint whose information and keysets are retained locally, whether or not the user trusts it for wallet operations.
_Avoid_: Added mint, cached mint

**Trusted Mint**:
A known mint approved for wallet operations.
_Avoid_: Active mint

**Built-in Payment Method**:
A payment method that coco models with method-specific behavior and validation. The built-in payment
methods are `bolt11`, `bolt12`, and `onchain`.
_Avoid_: Default method, native method

**Payment Method Handler**:
A method-specific implementation of coco's quote-backed payment lifecycle. Built-in payment
methods use dedicated handlers.
_Avoid_: Payment plugin, method switch

**Quote-backed Operation**:
A wallet operation whose local lifecycle is anchored to one or more mint quotes. Payment methods
can vary in quote parameters and endpoint fields, but quote-backed minting and melting share the
same durable saga shape for outputs, inputs, proof state, and recovery.
_Avoid_: Method flow, payment workflow

**Mint Operation**:
A durable, individually observable intent to claim value from one Mint Quote. Its outcome appears
as one mint history entry.
_Avoid_: Mint request, quote state

**Batch Mint Operation**:
A durable, individually observable intent to atomically claim value from an exact ordered group of
two or more compatible Mint Quotes through one issuance outcome. Each member appears as one mint
history entry sharing that outcome.
_Avoid_: Mint Operation parent, Mint Batch Attempt, transparent batch

**Batch Mint Member**:
An ordered allocation of an amount from one Mint Quote within a Batch Mint Operation. It is not a
child operation and has no independent outcome.
_Avoid_: Child Mint Operation, batch item, quote owner

**Mint Swap Operation**:
A durable parent Saga that moves value between two mints by referencing one exact source Melt
Operation and one exact destination Mint Operation. It exclusively coordinates their progress and
recovery until it stops, but never owns or duplicates either child's state.
_Avoid_: Child operation owner, transfer operation, generic Saga

**Quote Observation**:
A mint response that reports the current remote state of a quote. Coco may accept, merge, or ignore
it against the canonical quote row before any Quote-backed Operation is advanced from it.
_Avoid_: Quote refresh, subscription update

**Remote Quote Update Time**:
The mint-reported Unix timestamp, in protocol seconds, at which a quote last changed remotely. It is
distinct from Coco's local canonical quote row update time.
_Avoid_: Updated at, row timestamp

**Quote Identity**:
A methodless reference to a mint or melt quote by mint URL and quote ID. Mint quote identities and
melt quote identities are separate namespaces.
_Avoid_: Canonical quote ID, quote snapshot ID

**Payment Method Capability**:
A mint-advertised statement that a payment method supports a unit for minting or melting. Coco
derives payment method capabilities from NUT-04 and NUT-05 mint metadata.
_Avoid_: Payment option, method support flag

**Payment Request P2PK Requirement**:
A receiver-declared payment request condition requiring the payer to deliver ecash locked to a
NUT-11 P2PK spending condition. Coco uses it while satisfying a NUT-18 payment request as the
payer, not while creating an incoming payment request.
_Avoid_: Payment request key, P2PK target, payment request pubkey

**P2PK Locktime**:
A spending condition's Unix timestamp after which, according to the mint's clock, a P2PK proof
becomes spendable without a signature if it has no refund condition, or gains a P2PK Refund Path
if it does. It is not a deadline for spending the proof through its original authorization path.
_Avoid_: Expired proof, proof expiry, token expiry, Quote Expiry

**P2PK Refund Path**:
An alternative authorization path available after P2PK Locktime, requiring signatures from the
designated refund keys according to its own signature threshold.
_Avoid_: Automatic refund, token cancellation

**Melt Quote State**:
The mint's settlement state for a melt quote. `PAID` is terminal, while `PENDING` can return to
`UNPAID` when settlement fails; a newer `UNPAID` observation can therefore be more accurate than an
older `PENDING` observation.
_Avoid_: Payment status, melt lifecycle

**Mint Quote Claimability**:
Whether Mint Quote Accounting leaves paid value that Coco may claim into proofs after accounting
for completed local issuance and Mint Quote Reservations. Fixed BOLT11 quotes are all-or-nothing;
BOLT12 and on-chain quotes can remain claimable across partial balance claims.
_Avoid_: Mint quote paid state, payment status

**Mint Quote Accounting**:
The mint-reported cumulative amounts paid toward and issued from a Mint Quote. It is an input to
Mint Quote Claimability, not claimability by itself.
_Avoid_: Quote state, claimable amount

**Mint Quote Payment Observation**:
A newly observed increase in paid value for a mint quote. It is distinct from Mint Quote
Claimability because reusable mint quotes can already be claimable before another payment arrives.
_Avoid_: Mint quote paid state, payment status

**Mint Quote Reservation**:
The exclusive right of one Mint Operation or Batch Mint Operation to use a Mint Quote in a Wallet.
A pending or executing Mint Operation reserves its quote. An executing Batch Mint Operation
reserves all its members together. The operation's persisted state determines the reservation.
Settlement releases it. The quote can still receive payments while reserved.
_Avoid_: Remote issued amount, proof reservation, quote ownership

**Quote Expiry**:
The payment deadline advertised by a quote as a Unix timestamp in protocol seconds. For Mint Quote
claimability and observation, `null` or `0` means no advertised expiry; Mint Swap currently treats
only `null` that way. Otherwise the expiry is advisory metadata for initiating new payments, not a
determinant of Mint Quote Claimability, issuance, Operation Recovery, or Quote Observation. Melt
Quotes use their numeric expiry as a payment deadline.
_Avoid_: Claim deadline, quote invalidity

**Background Watcher**:
A session-scoped automatic observer that reconciles local quote or proof state with evidence from
a mint. Explicit caller operations remain available independently of automatic observation.
_Avoid_: Subscriptions, processors

**Background Processor**:
A session-scoped automatic coordinator that advances wallet operations from local state and events.
Advancement may require further mint interactions through the operation's own rules.
_Avoid_: Background Watcher, subscriptions

**Restore**:
The act of reconstructing a wallet's proofs for a mint from the wallet's deterministic secrets and the mint's state. Restore is distinct from operation recovery and does not create a persistent restored state.
_Avoid_: Recovery, Wallet Import, restored mint, restored wallet

**Operation Recovery**:
The act of reconciling persisted in-flight wallet operations after interruption so local operation state, proof state, and mint state agree again.
_Avoid_: Restore, restart, resume

**Sweep**:
The act of discovering proofs from a source Wallet Seed and exchanging their available value for newly issued proofs belonging to the destination Wallet. Unlike Restore, Sweep transfers value through a mint exchange.
_Avoid_: Restore, Wallet Import

**Owning Operation**:
The operation that holds a proof, as an input it reserved or an output it created, until the
operation releases it or finishes. The operation that reserved it takes precedence over the one that
created it. Only the Owning Operation decides that proof's state, so evidence about the proof goes
to it.
_Avoid_: Proof owner, reserving operation

**Pending Proof**:
A proof retained by the Wallet as unavailable while a mint-reported transaction remains unresolved.
Its return to spendable funds depends on resolving that transaction and respecting any local
operation that owns the proof.
_Avoid_: Unclaimed Send token, pending quote

**Exact Operation Request**:
Immutable mint request material owned by a durable operation and reused for both initial submission
and Operation Recovery. Quote signatures are not part of it; they are created at each submission.
_Avoid_: Retry request, regenerated request, execution attempt

**Ambiguous Operation Outcome**:
An operation outcome for which Coco cannot prove whether its Exact Operation Request affected the
mint. The operation retains its locally owned resources until Operation Recovery establishes a safe
result.
_Avoid_: Failed operation, timed-out operation

**Output Allocation**:
A durable commitment of deterministic counter positions to planned Cashu outputs. Output derivation
inside a transaction that does not commit is not an Output Allocation.
_Avoid_: Output generation, tentative outputs, counter increment

**Output Counter**:
The Wallet's durable high-water mark for the next deterministic output position at one mint and
keyset, including positions committed to outputs that were never issued. It is distinct from the
last position with a mint signature; Restore may advance this boundary but never lower it.
_Avoid_: Issued proof count, last signed position

**Keypair Allocation**:
A durable commitment of one purpose-specific Wallet derivation index and its derived keypair. Key
derivation inside a transaction that does not commit is not a Keypair Allocation.
_Avoid_: Key generation, tentative key, high-water-mark increment
