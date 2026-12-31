# Coding standards

Apply core-specific contracts only to the packages and behavior they govern.
Use [CONTRIBUTING](CONTRIBUTING.md) for contribution workflow, commands and test organization.

## Scope the review

Apply the accepted design to new and substantially reworked flows. A narrow fix may retain a legacy
boundary when it avoids worsening that boundary and reports relevant deviations. Touching a file alone
does not require migrating its whole module. Follow the owning design's migration scope.

For domain changes, follow [domain routing](docs/agents/domain.md) for vocabulary and relevant ADRs.
Distinguish an accepted design from its implementation status: an ADR can constrain future work without
proving that a feature already exists. Resolve conflicts explicitly rather than copying a legacy example
or treating a stale comment as the contract.

## Package boundaries

- Persistence: put repository interfaces in `packages/core`, reusable SQL repositories and schema
  logic in `packages/sql-storage`, and runtime bindings in the matching adapter:
  `packages/indexeddb`, `packages/sqlite3`, `packages/sqlite-bun`, or `packages/expo-sqlite`.
- Put storage conformance helpers shared by adapters in `packages/adapter-tests`.
- New workspace packages with build-time dependencies on internal `@cashu/coco-*` packages must
  declare those dependencies as `peerDependencies`; the [root build](scripts/build.ts) derives package
  order from that graph.

## Keep responsibilities clear

Extract shared domain rules or meaningful responsibility boundaries. Similar-looking code alone does not
justify a generic framework. Keep related behavior together so a reader can follow the workflow and its
invariants without unnecessary indirection. Judge cohesion and navigation cost rather than file length,
class count or number of interfaces.

Thin public API facades are intentional. Internal abstractions should hide meaningful behavior or
constrain authority; a narrow interface can be useful even with one implementation. Check the concrete
dependencies and composition wiring to establish what a module can actually do.

### Transactions

For Wallet persistence, operation coordination or storage adapters, read [ADR-0011](packages/core/docs/adr/0011-compose-wallet-transactions-in-the-owning-coordinator.md).

- Use one `run()` per atomic change. Inside it, access storage only through `tx`. Never nest
  transactions or retain `tx` after the callback returns.
- Keep queries read-only. Remote handlers return facts and have no access to storage or the event bus.
- Fix retry-sensitive inputs before `run()` because the whole callback may repeat. Keep remote I/O
  and unrelated async work out of the callback and its helpers.
- Check the facts that authorize each write in the same transaction. Await dependent calls
  sequentially. Guard against concurrent writers with durable revisions or conditional transitions.
- Commit authorization before remote submission. In the transaction that applies the result,
  reload the operation and match the result to its persisted request. Publish events after commit.

Before handoff, trace captured dependencies and report the commit boundaries and any deviations.
Run the affected behavior tests on memory and a persistent adapter.

See [ADR-0018 on releasing owned value](packages/core/docs/adr/0018-release-operation-owned-value-only-on-positive-evidence.md),
[ADR-0019 on allocation](packages/core/docs/adr/0019-never-lower-or-reclaim-allocated-positions.md) and
[ADR-0020 on Mint Swap coordination](packages/core/docs/adr/0020-mint-swap-exclusively-coordinates-its-children.md).

## Syntax and React conventions

- Prefer `import type` for type-only imports.
- Order imports as external, then internal or alias, then relative.
- In `packages/react`, use `useCallback` or `useMemo` when a value participates in dependencies.
- In `packages/react`, normalize unknown caught errors with
  `e instanceof Error ? e : new Error(String(e))`.

## Preserve domain meaning and compatibility

Validate inputs early; return empty arrays for no-op cases when appropriate to the contract. In core
and adapters, normalize mint URLs with `normalizeMintUrl()` before persistence. Check repository
mutations against their atomicity and invariant contracts under the transaction rules above.

Keep caller convenience at public boundaries and canonical domain representations internally. In core,
follow [amounts.ts](packages/core/amounts.ts) for public parsing and internal amount/unit contracts.
Preserve precision, unit provenance and intentional compatibility handling. Model distinctions that
change behavior explicitly in inputs, states and results. Keep any use of `any` tightly scoped and
justified.

Expose public APIs through the entry points declared in the package's `package.json`.
Review compatibility across the package's supported entry points, reachable public types, events and
persisted records. Core's [documented exports](packages/core/README.md#exports) include root, adapter and
plugin audiences. The consumer APIs and registration hooks exposed on [PluginContext](packages/core/plugins/types.ts)
are public compatibility commitments under [ADR-0021](packages/core/docs/adr/0021-plugins-use-consumer-apis-and-registration-hooks.md). An internal refactor can affect those contracts without changing root exports.

Apply the [repository compatibility policy](packages/core/README.md#repository-compatibility)
when reviewing changes to storage adapter contracts.

Preserve support for ordinary records written by older releases until an explicit migration or
breaking-change decision replaces it. Repairing an exceptional inconsistent state that an old
implementation might have produced is a separate decision. Assess severity, plausible likelihood,
existing recovery options, and the complexity or risk of the proposed fix. The small current userbase
informs likelihood; it does not establish that a state never occurred. Neither theoretical reachability
nor severity alone automatically requires a repair or blocks a change. Explain the assessment when it
affects the review outcome.

## Make failures and lifecycle guarantees deliberate

Use meaningful error categories where callers must distinguish rejection, retryable failure or an
uncertain remote outcome. In core and adapters, prefer the existing domain errors in
[Error.ts](packages/core/models/Error.ts). Preserve causes when wrapping failures. Ordinary errors are
appropriate for internal preconditions that need no separate caller behavior. Keep unavoidable message-matching
compatibility logic isolated and tested. Respect each flow's documented retry and recovery policy.

After an owner's `stop()` or `dispose()` resolves, it must not accept new work or leave subscriptions
and timers active. Account for resources acquired during shutdown and release late acquisition
results. Define and document whether already-started processing is drained or allowed to finish;
already-submitted remote requests may complete. Keep stopped runs from installing resources or
continuing discovery after a restart.

Invoke each snapshot of core event listeners synchronously in registration order. Never await
listener promises. Keep required coordination in the owning workflow, and give each Background
Watcher or Background Processor responsibility for the work it accepts and its shutdown. Await
plugin lifecycle hooks and their cleanup functions. See
[ADR-0022](packages/core/docs/adr/0022-do-not-await-public-event-listeners.md).

The proof-state watcher is the one documented exception to draining started work on shutdown; see
[ADR-0014](packages/core/docs/adr/0014-let-proof-watcher-shutdown-finish-started-work.md). It does
not change other owners' documented drain guarantees. Apply the incremental legacy policy above when
reviewing existing lifecycles.

Use structured diagnostic context. **Never log the seed returned by `seedGetter`**, including through
copies, cached values, encodings, object dumps or error context. This also applies to debug logging.

## Test behavior

Add or update tests with behavior changes whenever practical.
Name the public boundary that demonstrates the guarantee under change before writing the test, then
choose the first fit from this order:

1. The public surface (`Manager`, `ops.*`) against the real mint, in the integration suite. This is the
   default for workflows and interactions.
2. The same public surface with an in-process fake at a system boundary (transport, clock, storage
   failure), for failures, races and interrupted states a real mint cannot produce on demand. Use the
   real repositories and services behind the boundary.
3. A unit test, only for pure logic or a state-transition table.

Doubles must not remove the persistence, protocol or lifecycle behavior the test is meant to prove. Do
not mock Coco's own services or collaborators: such a test checks the mock, not the behavior. Avoid tests
that merely mirror implementation, read private fields, or repeat trivial delegation, and do not add
tests only to reach a coverage target.

Assert observable outcomes and relevant failure behavior. For recovery changes, exercise the historical
records or interrupted states that the change actually promises to handle, guided by the risk assessment
above. Keep tests deterministic and await asynchronous work explicitly; use controlled interleavings,
clocks or completion signals for races. Add persistent-adapter coverage when storage semantics matter;
do not require every backend or duplicate equivalent assertions
by default. Type-level contracts also need compiler verification.

Use the affected scripts and CI selection to establish what actually runs. A test's presence in a
directory is not evidence that a particular CI job executes it. Report exact verification commands and
results, including suites and storage backends exercised, relevant mint fee and unit configuration,
work left to CI, and any remaining uncertainty. Distinguish direct execution of a package's test entry
from running the integration runner's package matrix.

## Keep guidance accurate

Add JSDoc for public APIs and non-obvious flows. Comments should explain contracts, non-obvious
ordering, authority or compatibility decisions. Update affected public examples and API descriptions
with behavior or signature changes. Keep the reasoning
behind an architectural rule in its ADR and link to it here. Mechanical preferences belong in
configuration where practical; mixed local syntax is not evidence for an invented universal standard.

Tie review findings to a concrete affected behavior or agreed contract, with evidence and proportionate
severity. Distinguish required fixes from optional improvements and separately scoped legacy migrations.
