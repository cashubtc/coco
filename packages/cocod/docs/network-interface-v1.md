# Cocod Network Interface v1

Status: accepted and implemented for the authenticated TCP transport, the NPC extension,
Wallet and Coco Session lifecycle, Wallet Recovery Material, Cocod Process shutdown, balances,
Known Mints, Mint/Melt Quotes, Send/Receive and Quote-backed Operations, outgoing Payment Requests,
history, safe v1 events, and the OpenAPI description.

This document specifies cocod's machine-oriented network interface. The CLI uses v1 Wallet resources;
only the authenticated NPC extension retains unversioned command routes. The
[API reference](API.md#daemon-http-endpoints) lists every route.

Normative requirements use **MUST**, **MUST NOT**, **SHOULD**, and **MAY**.

## Goals

- Give local and remote clients one authenticated HTTP interface over TCP.
- Preserve Coco's durable quote and operation lifecycles instead of reducing them to CLI strings.
- Make retries, concurrent callers, and process restarts predictable.
- Keep Wallet Seed material and proof-bearing Coco models out of ordinary responses and logs.
- Generate a machine-readable interface description from the schemas used at runtime.

## Non-goals

- Mirroring every method on Coco's `Manager` class.
- Supporting multiple Wallets in one cocod process.
- Identifying or revoking individual Cocod Clients in the first interface version.
- Importing a Wallet from existing Wallet Recovery Material through the network interface.
- Providing native TLS termination.
- Supporting browser clients or defining a CORS policy.
- Preserving the current `{ output }` and `{ error }` response shapes in `/v1` resources.
- Providing durable event replay in the first interface version.
- Serializing proof-bearing Coco models or repository records into network responses.
- Providing one-shot server commands that hide the preparation and execution of an Operation.
- Maintaining cocod-owned copies of Coco resources, public identifier maps, or durable idempotency
  records.
- Hosting incoming Payment Requests or migrating the optional NPC extension into `/v1`.

## Domain language

The interface uses the [Coco Cashu](../../core/GLOSSARY.md) and
[Cocod Host](../GLOSSARY.md) glossaries routed by the repository's
[glossary map](../../../GLOSSARY-MAP.md).

**Wallet** is the durable, seed-rooted Cashu holding context. A Wallet continues to exist when cocod
is stopped or its seed is locked.

**Wallet Seed Access** describes whether this cocod process can currently derive Wallet secrets.
It is `locked` or `available`. It is not a client authentication session.

**Wallet Recovery Material** is the human-portable secret from which the Wallet Seed can be
reconstructed. Cocod represents it as a BIP39 mnemonic.

**Coco Session** is a running Coco instance through which cocod uses the Wallet. Cocod owns at most
one Coco Session. Starting or stopping a Coco Session does not create or delete the Wallet.

**Client Credential** authorizes one or more Cocod Clients to call the network interface. In v1,
clients share one administrative credential, so authentication proves owner-level authority rather
than an individual client identity. A Client Credential does not unlock the Wallet Seed and MUST
NOT be treated as Wallet-unlocking material.

The interface deliberately avoids the term "cocod session." It is ambiguous between the Coco
Session and client authentication.

## Process model

One cocod process owns exactly one state directory, listens on one TCP address, and manages zero or
one Wallet. Running multiple Wallets requires multiple cocod processes with distinct state
directories and listener addresses.

The process opens one Wallet database on first use and reuses it across Coco Sessions.
This keeps storage available to proof checks that can finish after Session disposal.

Cocod persists only hosting state: daemon configuration, Client Credential verification, Wallet
configuration and protected recovery material, and process metadata. Coco and its repositories own
durable Mint, Quote, Operation, proof, and history state. The network interface projects that state
into safe documents; it does not keep a parallel resource store or state machine.

Every Wallet-dependent command delegates its behavior to a public Coco interface. When the network
interface needs a capability Coco does not expose, that capability MUST land in Coco first. Cocod
MUST NOT bypass Coco through repository access or compensate with its own Wallet behavior.

The TCP listener and health endpoint can be available while no Wallet or Coco Session exists.
Wallet-dependent requests require a running Coco Session.

Cocod stores the Wallet mnemonic in its state directory. A passphrase is optional:

- Without a passphrase, the mnemonic is stored without application-level encryption. Access relies
  on the dedicated operating-system user and mode-`0700` state directory. Cocod starts a Coco
  Session without client-supplied unlocking material when the process starts.
- With a passphrase, the mnemonic is encrypted. Cocod starts with Wallet Seed Access locked and
  requires an explicit session-start request after every process restart.

This is an opinionated cocod policy, not an extension interface. "Unattended Coco Session start"
means the behavior when no passphrase is configured; it is not a client or mint login.

```text
client
  |
  | authenticated HTTP
  v
cocod process
  |-- zero or one Wallet
  |-- locked or available Wallet Seed Access
  `-- zero or one running Coco Session
```

## Lifecycle model

Lifecycle is represented by three related facts rather than one combined state.

### Wallet configuration

`wallet` is either `null` or a durable Wallet descriptor. The descriptor MUST NOT contain mnemonic,
seed, proof, or encrypted secret material.

### Wallet Seed Access

When a Wallet exists, `seedAccess.state` is one of:

- `locked`: cocod cannot derive Wallet secrets.
- `available`: cocod can derive Wallet secrets in memory.

`seedAccess` is `null` when no Wallet exists.

`seedAccess.requiresPassphrase` records the configured policy. When it is `false`, Wallet Seed
Access is available whenever the configuration is loaded. When it is `true`, Wallet Seed Access is
locked until a valid session-start request makes it available.

### Coco Session state

`cocoSession.state` is one of:

- `stopped`: no Coco Session exists.
- `starting`: cocod is constructing and recovering a Coco Session.
- `running`: the Coco Session is ready to serve Wallet-dependent requests.
- `stopping`: cocod is disposing the Coco Session.
- `failed`: cocod could not fully clean up a partial or running Coco Session; Wallet-dependent work
  is quarantined until process restart.

The status resource MAY retain a safe `lastFailure` after a failed transition. A failed start
returns to `stopped` when cleanup succeeds and transitions to `failed` when cleanup cannot be
confirmed.

### Invariants

- A missing Wallet implies `seedAccess: null` and `cocoSession.state: stopped`.
- A locked Wallet Seed implies that the Coco Session is not `starting` or `running`.
- A running Coco Session implies a configured Wallet and available Wallet Seed Access.
- A Wallet without a passphrase uses available Wallet Seed Access and starts a Coco Session when
  the cocod process starts.
- A Wallet with a passphrase starts with locked Wallet Seed Access and a stopped Coco Session.
- A failed start MUST attempt to dispose partially acquired resources and restore locked Wallet
  Seed Access when a passphrase is configured.
- A failed Coco Session MUST reject Wallet-dependent work and MUST NOT be restarted in-process.
- Stopping the cocod process MUST attempt to dispose the Coco Session before exit.
- Restarting cocod MUST NOT make passphrase-encrypted Wallet Seed material available automatically.
- Wallet-unlocking material MUST NOT be persisted, logged, returned, or used as a client
  credential.
- The Client Credential alone MUST NOT expose passphrase-encrypted Wallet Recovery Material.
- Retrieving Wallet Recovery Material MUST NOT start or stop a Coco Session or change its state.

### State transitions

```text
No Wallet
   | initialize without passphrase       | initialize with passphrase
   v                                     v
no passphrase                       passphrase configured
+ seed available                      + seed locked
+ session starting                    + session stopped
   |                                     |
   | startup succeeds                    | start session with passphrase
   v                                     v
session running                       seed available + session starting
                                         |
                                         | startup succeeds
                                         v
                                      session running

Any transition whose cleanup cannot be confirmed
   |
   v
Wallet configured + seed state determined by configuration + session failed
   |
   | restart cocod process
   v
normal configuration-specific startup path
```

## Process startup flow

Cocod process startup and Coco Session startup are separate. The process becomes reachable before
an unattended Coco Session finishes starting.

1. Create or verify the mode-`0700` state directory and acquire its exclusive process lease.
   Another process that owns the same state directory makes startup fail before state is loaded.
2. Load and validate daemon configuration and listener security. Load the administrative Client
   Credential, or automatically generate it when no credential exists. Invalid configuration fails
   the process before it binds a network listener.
3. Load and validate the Wallet configuration when present. A missing Wallet is valid; a malformed
   Wallet configuration fails the process before it binds.
4. Bind the TCP listener. `/health` and authenticated `/v1/status` are now available.
5. Choose the Wallet branch:
   - No Wallet: report `wallet: null`, `seedAccess: null`, and `cocoSession.state: stopped`.
   - Passphrase configured: report locked Wallet Seed Access and a stopped Coco Session.
   - No passphrase: make Wallet Seed Access available and transition the Coco Session to
     `starting` without waiting for a client request.
6. While starting a Coco Session, initialize repositories, plugins, Background Watchers, processors,
   and Operation Recovery through `initializeCoco()`.
7. On success, transition the Coco Session to `running`.
8. On failure, dispose partial resources and record `lastFailure`:
   - Confirmed cleanup transitions the session to `stopped`. Cocod does not retry automatically;
     an administrator may retry explicitly or restart the process.
   - Unconfirmed cleanup transitions the session to `failed` and requires process restart.

```text
process start
     |
     v
validate daemon, authentication, and Wallet configuration
     |
     v
bind authenticated TCP listener
     |
     +-- no Wallet ------------> session stopped; wait for initialization
     |
     +-- passphrase configured -> seed locked; session stopped; wait for start request
     |
     `-- no passphrase --------> seed available; session starting
                                      |
                                      +-- success -> session running
                                      |
                                      `-- failure -> session stopped or failed
```

Client Credential provisioning completes before the TCP listener binds. On first start, cocod
generates one opaque, high-entropy bearer credential with `wallet:read` and `wallet:admin`. The
daemon stores only its verifier. The local CLI stores the plaintext credential in a distinct
mode-`0600` client file, from which the Cocod Owner may provision other consumers.

The first interface version has no network credential-management endpoints. Several Cocod Clients
may share the administrative credential, and cocod cannot distinguish them. Credential rotation
is a host-local operation that atomically replaces the verifier and the local client file. Rotation
invalidates every copied credential.

## Transport and authentication

- Cocod MUST listen on TCP and defaults to `127.0.0.1:62626`.
- Listener overrides use `COCOD_LISTEN_HOST` and `COCOD_LISTEN_PORT`. Cocod MUST pass the validated
  host and port explicitly to the HTTP server and MUST NOT inherit generic `PORT` variables.
- Binding to a non-loopback address MUST require explicit configuration.
- Cocod does not terminate TLS in v1. Remote deployments MUST use a trusted TLS proxy such as Caddy.
- A TLS proxy supplies transport security only. Cocod MUST ignore forwarded client-identity headers
  and authenticate the Client Credential itself.
- `GET /health` MUST NOT require a Client Credential and MUST NOT reveal Wallet state.
- Every `/v1/*` request MUST be authenticated.
- Lifecycle mutation requires a client credential with the `wallet:admin` capability.
- Lifecycle status requires at least the `wallet:read` capability.
- The v1 administrative credential has both capabilities.
- Clients send the opaque credential in the `Authorization: Bearer` header.
- Client credentials MUST be read from a mode-`0600` file rather than command arguments.

Authentication proves that the bearer has Cocod Owner authority. Because v1 clients share one
credential, it does not identify which Cocod Client is calling, and it does not by itself grant
Wallet Seed Access.

Reads require `wallet:read`; commands require `wallet:admin`. A response that carries a secret or
bearer value, such as Wallet Recovery Material, an encoded Cashu token, or a Melt preimage, MUST
require `wallet:admin` and `Cache-Control: no-store`, including a read of an already created token.

Browser clients are outside v1 scope. Cocod does not emit permissive CORS headers and clients MUST
NOT expose the shared administrative credential to browser storage or browser application code.

## Legacy command compatibility

The only remaining unversioned command routes are the optional NPC extension's `/npc/address` and
`/npc/username`. They share the TCP listener, require the administrative Client Credential, and keep
their `{ output }` and `{ error }` envelopes. Balance, Known Mint, Lightning, Cashu, Payment
Request, history, and event commands use the v1 resources, and their legacy routes are removed.
This is a compatibility break: older Wallet clients MUST migrate to `/v1`; removed paths have
no compatibility aliases. Authenticated requests to them return `404` through the existing fallback
(unauthenticated requests still return `401`). Public `/health` and the v1 lifecycle endpoints
remain available. NPC address reads require `wallet:read`; username commands require `wallet:admin`.
Cocod does not run a Unix listener or a second compatibility transport.

The legacy `/stop` route is not carried forward. The CLI uses the authenticated v1 process-shutdown
resource instead.

## Client endpoint selection

Without an explicit endpoint, the CLI uses `http://127.0.0.1:62626` and may automatically start a
local Cocod Process when it cannot connect. With `--url` or `COCOD_URL`, the CLI uses the supplied
endpoint and MUST NOT start a Cocod Process. This distinction affects local process discovery only;
local and remote clients use the same HTTP resources and authentication.

## Common representation rules

- Request and response bodies use JSON.
- Timestamps use RFC 3339 UTC strings.
- Identifiers are Coco's own identities; cocod MUST NOT persist a translation table. A Known Mint is
  identified by Coco's normalized Mint URL, a Quote by its `mintUrl` and `quoteId` within its `mint`
  or `melt` namespace, and an Operation by Coco's Operation ID.
- Amounts are lossless decimal integer strings no larger than 2^64 - 1. Request amounts MUST be
  positive; response amounts MAY be `"0"`. Each document states the unit its amounts use.
- Successful responses contain the documented resource directly, not an `{ output }` envelope.
- Error responses use the common error document below.
- Sensitive request fields MUST be redacted from structured logs.
- Undeclared query parameters and repeats of a non-repeatable parameter return
  `400 invalid_request` with the parameter name in `details.parameter`.
- Sensitive routes return `Cache-Control: no-store` on successes and errors, including
  authentication and validation failures.

```json
{
  "error": {
    "code": "session_transition_in_progress",
    "message": "The Coco Session is stopping",
    "retryable": true,
    "details": {
      "state": "stopping"
    }
  }
}
```

`code` is stable interface data. `message` is diagnostic text and clients MUST NOT branch on it.
`details` is optional and its schema depends on `code`.

Cocod maps a Coco failure to a Wallet-domain code only when Coco raises a typed error for that
condition, and MUST NOT infer codes from error messages. Messages are fixed phrases; they never
carry Mint responses, Wallet data, or the text of the underlying error. An untyped Coco failure
returns `500 coco_error`; a new stable code requires a corresponding typed Coco error first.

## Quote-backed Wallet resources

### Representation

- Responses are stable cocod documents. They MUST NOT contain proofs, proof secrets, blinded
  messages, serialized output data, or repository rows. Melt preimages appear only in administrative
  execute and result responses. Only Send execute/result responses contain encoded tokens.
- Paginated collections accept `offset` and `limit` and return `{ items, offset, limit }`. Pages are
  not snapshots; concurrent changes may shift later pages.
- `GET` requests MUST NOT initiate financial transitions. A Mint information read MAY let Coco
  refresh stale Mint metadata.
- Undeclared query parameters, and repeats of a non-repeatable parameter, return
  `400 invalid_request` with the parameter name in `details.parameter`.
- Commands without inputs accept no body or an empty JSON object.

### Preparation and execution

An Operation creation request prepares and persists the Operation and returns `201 Created`.
Preparation can reserve proofs. The request handler MUST NOT also execute the Operation.
For Melt, Send and Receive, inspect the prepared amounts and fees before explicitly executing or
cancelling. After execution, read or refresh the Operation to determine the outcome.

Coco automatically redeems paid Mint Quotes from trusted Mints by default. This can happen before
a client prepares an Operation, when a Quote is refreshed, or during recovery. A prepared Mint
Operation is `pending` and can finalize without a separate command. Its `/execute` endpoint asks
Coco to advance it or return its terminal state. If another claim holds a fixed Quote or issuance
has already completed, preparation returns `409 mint_quote_claim_conflict`. Inspect the Quote,
history and balance before taking further action.

`GET /v1/quotes/{type}?state=pending` lists pending Quotes. Only `pending` is supported and it
is the default. The separate `/{quoteId}?mintUrl=…` route accepts Mint-assigned IDs, including
the literal ID `pending`.

The CLI makes separate prepare and execute requests. After a lost prepare response, use
`cocod operations prepared <type>` to find the ID. After an execution failure the CLI reads the
Operation and reports its state. It never retries execution automatically. Use
`cocod operations show` to inspect it and `cocod operations cancel` to cancel prepared work.
The separate administrative command `cocod operations result` retrieves a Send token or available
Melt receipt. `receive bolt11` creates a Quote and prepares a pending Mint Operation for automatic
redemption.

### Lifecycle failures

| Condition                                                | Status | Code                             |
| -------------------------------------------------------- | ------ | -------------------------------- |
| Operation or Quote is missing                            | 404    | `not_found`                      |
| Command unavailable in the Operation's current state     | 409    | `invalid_operation_state`        |
| Operation changed concurrently under its lock            | 409    | `operation_conflict`             |
| Another command for the Operation is running             | 409    | `operation_in_progress`          |
| Operation or Quote is coordinated by a Mint Swap         | 409    | `operation_coordinated`          |
| Fixed Mint Quote already claimed or issued               | 409    | `mint_quote_claim_conflict`      |
| Prepared outputs require a new keyset                    | 409    | `output_keyset_inactive`         |
| Selected Mint is unknown or untrusted                    | 409    | `mint_unavailable`               |
| Coco rejected the Wallet request as invalid              | 400    | `invalid_request`                |
| Mint answered with a protocol error                      | 409    | `mint_rejected`                  |
| Mint could not be reached or failed                      | 502    | `mint_unreachable`               |
| Result is not available in the Operation's current state | 409    | `operation_result_not_available` |

`invalid_operation_state` details carry `operationType`, `operationId`, the observed `state`, and
`expectedStates`, plus `quoteState` when the Melt Quote's state rather than the Operation's own state
blocks the command. `mint_rejected` details carry the Mint's NUT error code as `mintErrorCode`, or its
HTTP status as `mintStatus`.

`mint_unreachable` is retryable, except for commands that may already have reached the Mint, such as
execute. Their outcome is uncertain: the Operation is authoritative and the client MUST read or
refresh it before choosing another command.

The daemon uses Bun's maximum idle timeout of 255 seconds so a command waiting on a Mint
is not disconnected by the 10 second default. A lost response still requires reading or refreshing
the Operation before retrying. See [the route reference](API.md#v1-quote-backed-operations).

## Events

`GET /v1/events` requires `wallet:read` and a running Coco Session. Success uses
`Content-Type: text/event-stream` and `Cache-Control: no-store`; failures before streaming use the
standard JSON error document. Each `data` line contains `{ type, timestamp, data }`, with a UTC
timestamp and one safe resource invalidation:

| Type                | Data                                                             |
| ------------------- | ---------------------------------------------------------------- |
| `history.updated`   | The safe History document, without tokens, requests, or metadata |
| `operation.updated` | `operationType`, `operationId`, `mintUrl`                        |
| `quote.updated`     | `quoteType`, `mintUrl`, `method`, `quoteId`                      |
| `mint.updated`      | `mintUrl`                                                        |
| `balance.updated`   | `mintUrl`                                                        |

Clients fetch initial state from the resources and refetch after invalidations. Events have no IDs
or durable replay. The stream starts with a `: connected` comment and sends `: keep-alive` comments
every five seconds. Each keep-alive rechecks the original Client Credential against the current
verifier and required capability; a revoked credential, removed `wallet:read`, or failed credential
check closes the stream.

The stream closes as soon as its Coco Session starts stopping or the client disconnects. Closing
releases all subscriptions without waiting for a keep-alive. Its application queue is
bounded to 256 chunks, including comments; if another chunk arrives while full, it closes and
releases subscriptions. Already queued chunks may still drain. Clients reconnect and refetch after
any disconnect. The stream does not publish lifecycle status; use `GET /v1/status` to observe
session start or shutdown completion. The unversioned event route has been removed.

`cocod history --watch` uses `/v1/events`. After each connection opens, it refetches the newest
history page and refetches entries by ID. Repeated notifications for a queued ID share a read.
The client pauses consumption at 256 queued IDs. It suppresses unchanged documents for 256
recent IDs, so older entries may appear again. New optional response fields and unknown event
families are ignored. The watch reconnects after transport or retryable resource failures and
exits on a non-retryable error such as a stopped Coco Session. The reconnect page is bounded by
`--limit`. Use paginated history to check beyond that page.

## Interface description

Authenticated `GET /v1/openapi.json` requires `wallet:read` and returns an OpenAPI 3.1 document
from the route metadata and runtime schemas. It remains available in every Wallet and Coco
Session state. The committed copy, [openapi-v1.json](openapi-v1.json), describes only the implemented
lifecycle, balances, Known Mint, history, Quote-backed Operations, Send/Receive, outgoing Payment
Request, event, and description routes; the NPC extension retains its separate contract.

Run `bun run generate:interface` from `packages/cocod` after changing route metadata or schemas.
`bun run check:interface` and the Cocod tests check the committed document against runtime metadata.
Resource families added later should own their schemas alongside their routes, re-exporting shared
names through `src/v1/resource-schemas.ts` when needed; common schema nodes live in
`src/v1/schema-nodes.ts`.

Within v1, new routes and optional response fields are additive. Removing or renaming a route or
field, adding required inputs, narrowing accepted values, or changing identity, amount, error, or
Operation semantics requires a new interface version.

The shared Coco error mapper uses typed errors to select stable codes; it never infers codes from
messages. It exposes fixed diagnostic phrases, preserving underlying errors only as internal causes.
The Wallet information and Known Mint routes below use these shared errors.

## Wallet information and Known Mints

These implemented resources require a running Coco Session. Reads require `wallet:read`; Mint
registration and trust commands require `wallet:admin` and accept an optional `Idempotency-Key`.

### Balances

`GET /v1/balances` returns `{ items }`, with one document per Mint and unit containing `mintUrl`,
`unit`, `spendable`, `reserved`, and `total`. Amounts are decimal strings. Reserved value is ready
proof value assigned to an Operation; total is spendable plus reserved. Pending, inflight, and
spent proofs are excluded. Repeatable `mintUrl` and `unit` parameters restrict the result;
`trustedOnly=true` restricts it to Trusted Mints. Mint URLs are normalized by Coco.

### Known Mints

- `GET /v1/mints?trustedOnly=true` lists only Trusted Mints; omit the filter to list all Known Mints.
- `POST /v1/mints` accepts `{ mintUrl, trusted? }`, registers a Known Mint, and returns it with
  `200 OK`. Registration is idempotent. A new Known Mint is untrusted unless the request sets
  `trusted`. Omitting it for an existing Known Mint preserves its trust decision. Session startup
  trusts the configured Mint only on first registration. Restarting respects stored revocations.
  The NPC extension syncs incoming Quotes only from Mints the Wallet already trusts.
- `POST /v1/mints/trust` and `POST /v1/mints/untrust` accept `{ mintUrl }`. Trusting or untrusting
  an unknown Mint returns `404 not_found`. A committed trust change succeeds even if Coco's
  subsequent metadata refresh fails.
- `GET /v1/mints/info?mintUrl=…` returns `{ mintUrl, info }` for a Known Mint. Coco may refresh stale
  metadata while resolving this read.
- `GET /v1/mints/payment-method-capabilities?mintUrl=…` returns `{ mintUrl, items }` containing
  enabled NUT-04/NUT-05 methods and units. Amount bounds are decimal strings or `null`.

Known Mint documents contain `mintUrl`, `name`, `trusted`, `createdAt`, and `updatedAt`.
Unknown Mint information or capability reads return `404 not_found` without registering it.
An unreachable Mint returns `502 mint_unreachable` with `retryable: true` and `Retry-After: 1`.

### History

`GET /v1/history?offset=0&limit=20` returns `{ items, offset, limit }`, newest first. `offset` is
nonnegative; `limit` is 1–100 and defaults to 20. Equal timestamps retain Coco's descending ID
order. Pages are not snapshots: concurrent changes may shift subsequent pages.

`GET /v1/history/{historyEntryId}` returns one projected entry, or `404 not_found`. IDs use Coco's
operation-prefixed form (such as `send:{operationId}`) or `legacy:{legacyHistoryId}`. URL-encode
the complete ID as one path segment. Malformed IDs or parameters return `400 invalid_request`.

History documents expose ID, type, source, state, Mint URL, unit, decimal-string amount, and UTC
timestamps, with nonempty Operation and Quote IDs when applicable. They omit tokens, proof
secrets, payment requests, metadata, and error text. Stored legacy history remains readable;
entries superseded by current Operations follow Coco's deduplication rules.

## Send, Receive, and outgoing Payment Requests

[API.md](API.md#send-receive-and-outgoing-payment-requests) lists the implemented routes and
capabilities; [openapi-v1.json](openapi-v1.json) defines their exact request and response shapes.
These resources require a running Coco Session and honor the lifecycle admission errors above.

Creating a Send or Receive Operation returns `201 Created` after preparation and MUST NOT execute
it. Preparation persists the Operation and may reserve proofs. Execute is an explicit administrative
command. Read/list documents expose safe state, Mint, unit, amount, fee, and timestamps without proofs,
secrets, output data, or tokens. Collections use newest-first pagination with an ID tie-breaker;
concurrent changes can shift pages. Commands without inputs accept no body or an empty JSON object.

Send execute returns `{ operation, result: { token } }`. Its result endpoint returns `{ token }`
only while the Operation is pending or finalized and retains a token. Both endpoints require
`wallet:admin` and MUST use `Cache-Control: no-store`, including on errors. A read credential can
inspect the Operation but cannot retrieve its token. Optional `Idempotency-Key` replay does not
bypass authorization or Coco Session availability. If the prepare response is lost, reuse the
same key and validated request within the [replay window](#concurrency-and-retries). After
expiry or a daemon restart, inspect the prepared collection before creating another Operation.

`POST /v1/payment-requests/evaluate` accepts `{ request }` and reports the amount, unit, transport,
allowed Mints, payable Mints, and spending condition Coco resolves, without raw request or transport
details. It accepts both `creqA` and `creqB`. A Send created from a Payment Request source pays
in-band requests only; other transports return `409 unsupported_behavior`.

Without an explicit `mintUrl`, cocod uses the configured Mint when Coco reports it payable for the
requested or supplied amount, otherwise the first payable Mint, and returns
`409 payment_request_unpayable` when there is none. Evaluation takes no amount, so for an amountless
request its `payableMints` only reflect allowed Mints with a balance in the request's unit.
Preparation supplies an amount hint to Coco's parse step; that affordability check is nominal and
preparation still applies the complete fee/proof plan. An explicit `unit` requires an explicit
`amount`; both are validated by Coco against the request.

Ordinary Send `amount` is gross token value; Receive deducts the Mint's input fees. A Payment Request
amount is the receiver's net target. Coco covers receiver fees automatically, so the prepared Send's
`amount` may exceed that target, while its `fee` remains the payer's separate swap fee. Existing
eligible proofs may satisfy a Payment Request directly without a swap. Cocod delegates these
choices and P2PK spending conditions to Coco.

| Condition                                     | Status | Code                             |
| --------------------------------------------- | ------ | -------------------------------- |
| Operation missing                             | 404    | `not_found`                      |
| Command unavailable in the current state      | 409    | `invalid_operation_state`        |
| Concurrent Operation change                   | 409    | `operation_conflict`             |
| Another command already running               | 409    | `operation_in_progress`          |
| Selected Mint unknown or untrusted            | 409    | `mint_unavailable`               |
| Invalid token, request, amount, or unit       | 400    | `invalid_request`                |
| Mint protocol rejection                       | 409    | `mint_rejected`                  |
| Mint unreachable                              | 502    | `mint_unreachable`               |
| Send token not available in current state     | 409    | `operation_result_not_available` |
| Payment Request uses an unsupported transport | 409    | `unsupported_behavior`           |
| No Known Mint can pay the Payment Request     | 409    | `payment_request_unpayable`      |

State errors carry `operationType`, `operationId`, `state`, and `expectedStates`. Mint errors use
fixed safe messages. Remote failures from execute or reclaim are not marked retryable because the
command may already have affected the Mint. Clients MUST read or refresh the Operation before
choosing another command. Cancel releases a prepared Send's reservations or cancels an unexecuted
Receive; reclaim reconciles a pending Send's proofs through Coco.

## Health

### `GET /health`

Reports only whether the HTTP process can answer requests.

```json
{
  "status": "ok",
  "interfaceVersion": "1"
}
```

This endpoint does not prove that a Wallet exists, its seed is available, or a Coco Session is
running.

## Lifecycle status

### `GET /v1/status`

Returns the complete authenticated lifecycle status.

```json
{
  "daemon": {
    "version": "0.1.0",
    "interfaceVersion": "1"
  },
  "wallet": {
    "configuredAt": "2026-08-16T12:00:00.000Z"
  },
  "seedAccess": {
    "state": "locked",
    "requiresPassphrase": true
  },
  "cocoSession": {
    "state": "stopped",
    "startedAt": null,
    "lastFailure": null
  }
}
```

When no Wallet exists, `wallet` and `seedAccess` are `null`.

`lastFailure`, when present, uses the safe fields `code`, `message`, and `occurredAt`. It MUST NOT
contain Wallet-unlocking material, Wallet Seed material, repository connection strings, or raw
third-party responses.

## Initialize a Wallet

### `POST /v1/admin/wallet/initialize`

Creates the single Wallet owned by this cocod process. This command requires `wallet:admin`.

Request:

```json
{
  "passphrase": "optional seed-encryption passphrase"
}
```

Omitting `passphrase` enables unattended Coco Session start. Providing a non-empty passphrase
requires explicit session start after process restart.

Behavior:

- The state directory MUST be mode `0700`; secret-bearing files MUST be mode `0600`.
- Configuration writes MUST be atomic.
- Initialization without a passphrase MUST start a Coco Session without another client request.
- Initialization with a passphrase MUST leave Wallet Seed Access locked and the Coco Session
  stopped.
- Repeating initialization after a Wallet exists returns `wallet_already_configured`.
- The interface does not provide remote Wallet deletion or reset in v1.
- Cocod generates the Wallet Recovery Material and returns its mnemonic as `generatedMnemonic`.
  Sensitive responses MUST NOT be cached or logged.
- Initialization without a passphrase returns `202 Accepted` while the automatic Coco Session
  start is in progress. Initialization with a passphrase returns `201 Created`.

## Retrieve Wallet Recovery Material

### `POST /v1/admin/wallet/recovery-material`

Returns the host-generated Wallet Recovery Material so the Cocod Owner can back it up again. This
command requires `wallet:admin` and is available in every Coco Session state, including `failed`.

For a Wallet configured with a passphrase:

```json
{
  "passphrase": "Wallet Seed encryption passphrase"
}
```

A Wallet without a passphrase uses an empty JSON object.

Behavior:

- A Wallet without a passphrase returns its mnemonic to an authenticated administrative client.
- A Wallet with a passphrase requires and validates that passphrase on every retrieval. The Client
  Credential or a running Coco Session MUST NOT bypass this requirement.
- Retrieval decrypts only for the response. It MUST NOT start or stop a Coco Session, persist the
  passphrase, or change the reported Wallet Seed Access or Coco Session state.
- A successful response is `{ "mnemonic": "..." }` and includes `Cache-Control: no-store`.
- Request bodies and response bodies MUST NOT be logged. A safe audit log MAY record that retrieval
  occurred without recording Wallet Recovery Material, the passphrase, or the Client Credential.
- Missing or invalid passphrases use the same safe error semantics as Coco Session start.
- The operation is repeatable and does not require an `Idempotency-Key`.

## Start a Coco Session

### `POST /v1/admin/session/start`

Makes Wallet Seed Access available when necessary, constructs the Coco Session, and runs Coco
startup recovery. This command requires `wallet:admin`.

For a Wallet configured with a passphrase:

```json
{
  "passphrase": "Wallet Seed encryption passphrase"
}
```

A Wallet without a passphrase uses an empty JSON object.

Behavior:

- When a passphrase is configured, cocod validates it and acquires Wallet Seed Access before
  accepting the transition. Otherwise no unlocking material is required.
- A valid request transitions the session to `starting` and returns `202 Accepted` with status.
- Clients observe completion by polling `GET /v1/status`; the event stream does not carry Coco
  Session lifecycle transitions.
- Calling start while the session is `running` is idempotent and returns `200 OK` with status.
- Calling start while the session is `starting` returns `202 Accepted` with status.
- Calling start while the session is `stopping` returns `409 session_transition_in_progress`.
- Calling start while the session is `failed` returns `session_restart_required`.
- A failed Wallet Seed Access attempt returns `wallet_unlock_failed` without revealing why it
  failed.
- Startup failure records `lastFailure`. After confirmed cleanup it returns the session to
  `stopped`; Wallet Seed Access is locked when a passphrase is configured and remains available
  otherwise. Unconfirmed cleanup transitions the session to `failed`.

Request-supplied Wallet-unlocking material MUST NOT be retained after Wallet Seed Access has been
acquired.

## Stop a Coco Session

### `POST /v1/admin/session/stop`

Stops Wallet-dependent work, disposes the Coco Session, and removes seed bytes retained by that
session from reachable application state. This command requires `wallet:admin`.

Behavior:

- A running session transitions to `stopping` and returns `202 Accepted` with status.
- Calling stop while the session is `stopped` is idempotent and returns `200 OK` with status.
- Calling stop while the session is `stopping` returns `202 Accepted` with status.
- Calling stop while the session is `starting` requests cancellation; cocod MUST finish cleaning up
  before reporting `stopped`.
- New Wallet-dependent requests MUST be rejected once stopping begins. Cocod closes event streams
  and waits for admitted Wallet commands before disposing the Manager. A disconnected client
  does not cancel an admitted command. This work counts against the shutdown deadline.
- Successful disposal results in a stopped session. Wallet Seed Access becomes locked when a
  passphrase is configured and remains available otherwise.
- Explicit stop remains in effect until another session-start request or process restart. Cocod
  MUST NOT immediately undo an explicit stop by starting another session.
- Disposal failures MUST be logged safely, reflected in `lastFailure`, and transition the session
  to `failed`; they MUST NOT leave the interface reporting the session as running.
- Graceful shutdown has a configurable deadline that defaults to 30 seconds. If cleanup cannot be
  confirmed by the deadline, the Coco Session transitions to `failed`.

## Process shutdown

### `POST /v1/admin/process/stop`

Requests graceful termination of the Cocod Process. This command requires `wallet:admin` and
returns `202 Accepted` before closing the listener.

After accepting the request, cocod stops accepting new work, closes its listener, and attempts to
stop the Coco Session within the configurable 30-second deadline. Disconnecting the initiating
client does not cancel an accepted shutdown. Successful cleanup exits zero; cleanup that cannot be
confirmed records and logs a safe failure and exits non-zero.

The endpoint requests termination of the current process; it does not promise that the deployment
remains stopped. A process supervisor or container runtime may start another Cocod Process. Local
and remote `cocod stop` commands call this same endpoint.

## Wallet-dependent requests

Wallet-dependent v1 routes MUST behave consistently with lifecycle state:

- `running`: process the request.
- `starting` or `stopping`: return `session_transition_in_progress`, normally with `503` and a
  `Retry-After` header.
- `failed`: return `session_restart_required` with `503`.
- `stopped` with locked Wallet Seed Access: return `wallet_locked` with `423 Locked`.
- `stopped` with available Wallet Seed Access: return `session_stopped` with `503`. It is not
  retryable: an explicit stop stays in effect until an administrator starts the Coco Session.
- no Wallet: return `wallet_not_configured` with `409 Conflict`.

Read-only process endpoints such as `/health` and authenticated `/v1/status` remain available in
every state.

## Concurrency and retries

- Lifecycle mutation requests SHOULD include an `Idempotency-Key` header. Other commands MAY
  include it where documented.
- Identical requests with the same key join pending work. Successful results can be replayed for
  **300 seconds after completion** within the same Cocod Process. Replaying a result does not
  extend the window. Failed commands are removed. A failure can still have a remote effect.
- Identity includes the method, concrete path, parsed parameters and body. Reusing an active key
  with a different request returns `409 idempotency_key_conflict`. Authorization and Wallet
  availability are checked before replay.
- The process holds up to 1,024 keys. When every slot is pending or within its replay window, new
  keys receive `503 idempotency_capacity_exceeded` before execution. Existing keys still work.
- After expiry or process restart a key is new. Reconcile through `GET /v1/status` and the
  affected Wallet resources before deciding whether to submit another command.
- Cocod serializes lifecycle transitions.
- Concurrent callers observe the same transition; cocod MUST NOT construct two Coco Sessions.
- Disconnecting the initiating client does not cancel an accepted transition.

## Required interaction scenarios

Implementations and contract tests MUST cover these scenarios.

### First start

1. Start cocod; `/health` reports `ok`.
2. Authenticate and read `/v1/status`; no Wallet is configured.
3. Initialize a Wallet with or without a passphrase.
4. Store the generated Wallet Recovery Material outside cocod. If delivery is interrupted, retrieve
   it through the authenticated recovery-material endpoint.
5. Without a passphrase, poll status while cocod starts the Coco Session automatically.
6. With a passphrase, explicitly start the Coco Session and then poll status.

### Unattended process restart

1. Configure a Wallet without a passphrase and stop the cocod process.
2. Start cocod again.
3. Cocod loads the Wallet with available Wallet Seed Access and starts a Coco Session.
4. Clients poll status until the session is running; no unlocking request is required.

### Passphrase-protected process restart

1. Configure a Wallet with a passphrase and stop the cocod process.
2. Cocod disposes the Coco Session before exit.
3. Start cocod again.
4. The Wallet remains configured, Wallet Seed Access is locked, and the session is stopped.
5. A client explicitly starts a new Coco Session with the passphrase.

### Failed session start

1. Request a session start, supplying the passphrase when one is configured.
2. Coco startup or Operation Recovery fails.
3. Cocod attempts to dispose partial resources.
4. Confirmed cleanup reports `stopped` and a safe `lastFailure`; a later start request can retry.
5. Unconfirmed cleanup reports `failed`; the process must restart before another start request.

### Concurrent start

1. Two authorized clients request start concurrently.
2. Cocod accepts one transition.
3. Both clients observe the same starting or running session.
4. Only one Coco Session is constructed.

### Stop during startup

1. A start request is accepted.
2. Another authorized client requests stop while startup is in progress.
3. Cocod cancels or finishes startup, disposes all acquired session resources, restores Wallet
   Seed Access according to the Wallet configuration, and reports stopped.

## Wallet Import

Wallet Import is not part of the network interface in v1. A later host-local workflow may
initialize cocod from existing Wallet Recovery Material. After Wallet Import, Coco Restore remains
a separate action that reconstructs proofs from mints; importing the mnemonic does not itself
restore proofs.
