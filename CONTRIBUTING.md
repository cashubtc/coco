# Contributing to coco

Small fixes can go straight to a pull request. Start with an issue or design discussion for new
packages, adapters or public APIs, significant changes to existing APIs, protocol changes, and
large refactors. If scope is unclear, describe the problem and proposed approach in an issue.

## Developing coco

The affected package's `package.json`, root scripts and tool configuration own commands, formatting,
compiler settings and coverage requirements. If prose disagrees, follow executable configuration and
flag or fix the prose.

- Use Bun for workspace installation and scripts. For compatible Node and Bun versions, see the
  relevant [CI workflow](.github/workflows).
- Install dependencies from the repo root:

  ```bash
  bun install
  ```

- Before running Cocod commands, follow its [development setup](packages/cocod/README.md#development)
  for the workspace build prerequisite and command sequence.

### Repository map

- `packages/core` - storage-agnostic core library, services, operations, models,
  repositories, and tests
- `packages/react` - React hooks and providers for the core package
- `packages/adapter-tests` - shared contract test helpers for storage adapters
- `packages/sql-storage` - shared SQL repositories and schema for the SQLite adapters
- `packages/indexeddb` - IndexedDB adapter for web environments
- `packages/expo-sqlite` - Expo SQLite adapter for React Native and Expo apps
- `packages/sqlite3` - `better-sqlite3` adapter for Node.js
- `packages/sqlite-bun` - Bun SQLite adapter
- `packages/cocod` - Cashu wallet CLI and daemon built on the workspace packages (private,
  not published)
- `packages/docs` - VitePress documentation site

### Common commands

From the repository root:

```bash
bun run build
bun run typecheck
bun run docs:dev
bun run docs:build
```

Useful package-level commands:

```bash
bun run --filter='@cashu/coco-core' test:unit
bun run --filter='@cashu/coco-react' lint
bun run --filter='cocod' test
```

The plain `test` scripts in core and the SQLite adapters include mint-backed tests.
Use the integration runner below to provision their mints.

Run the smallest relevant test set for your change. If you touch shared logic,
running `bun run build`, `bun run typecheck`, and the affected package tests is a
good default.

### Integration tests

Integration tests run against a real local mint in Docker, so Docker must be installed and running.
Core also gets a second mint, exposed as `MINT_URL_2`, for workflows such as Mint Swap that need two:

```bash
bun run test:integration                         # every package
bun run test:integration core                    # one package, by directory name
bun run test:integration core -t 'melt'          # filter by test name
bun run test:integration core --custom-unit usd  # run the suite in a non-sat unit
```

Run what your change can affect and leave the rest to CI, which selects workflows by changed path:

| Changed                                     | Run                                   |
| ------------------------------------------- | ------------------------------------- |
| `packages/core`                             | `core`                                |
| React Send observers                        | `react`                               |
| Amount or unit handling                     | `core`, then `core --custom-unit usd` |
| A storage adapter                           | That adapter                          |
| `packages/sql-storage`                      | `sqlite-bun`                          |
| `packages/adapter-tests/src/integration.ts` | `core` and `sqlite-bun`               |
| Repository contracts or schema              | Every package                         |
| `packages/cocod`                            | `bun run --filter='cocod' test`       |
| Docs only                                   | Nothing                               |

Custom-unit runs and the auth suite (`scripts/auth_mint/test-auth-integration.sh`) run separately.

Both runners default to `--mint-profile legacy`. Run `./scripts/v3_mint/check.sh` to build and
verify the [independent v3 fixture](scripts/v3_mint/README.md) with cashu-ts. Use `--fixture-only`
for individual v3 or mixed checks while Coco's public `02` keyset admission remains closed.

The runner builds test dependencies and starts each mint on a free port. Run one suite invocation
at a time per worktree because concurrent builds share output files. Separate worktrees can run in
parallel. If a run is killed with `SIGKILL`, list its leftover containers with
`docker ps --filter name=cdk-mint-`.

To run the core entry file against two existing test mints with distinct seeds, supply both URLs:

```bash
bun run build:test:core
MINT_URL=http://localhost:3338 MINT_URL_2=http://localhost:3339 \
  bun test packages/core/test/integration/integration.test.ts
```

#### IndexedDB browser tests

The local runner uses Chromium and starts the test mint. On Linux systems missing Chromium's
shared libraries, add `--with-deps` to the install command.

```bash
bun --cwd packages/indexeddb playwright install chromium
bun run test:integration indexeddb
bun run test:integration react
```

The React browser suite exercises the hooks with a real Manager and IndexedDB in Chromium.
Run `bun run --filter='@cashu/coco-react' test` separately for the jsdom suite.

To match CI on Linux, install all three browsers and their system dependencies:

```bash
bun --cwd packages/indexeddb playwright install --with-deps chromium firefox webkit
CI=1 bun run test:integration indexeddb
```

#### Writing an integration test

Choose the public API boundary and storage coverage separately. Add portable wallet behavior to
`packages/adapter-tests/src/integration.ts` when it should run across adapters, using the harness's
repository factory. Use a core-only suite when the intended coverage is core-specific, and explain
that scope. Tests that need fresh funding or multiple Coco Sessions can use the shared harness.

- Use the harness's mint URL and custom unit for portable tests. Standalone suites read
  `MINT_URL` and `CUSTOM_UNIT` (in the browser, `import.meta.env.VITE_MINT_URL` and
  `import.meta.env.VITE_CUSTOM_UNIT`). Exercise `initializeCoco`, `ops.*`, `wallet` and `history`.
- Fund the wallet with a real mint operation (see `mintAmount` in the shared harness). Assert
  balances, operation states and history, using the selected unit for amounts and fees.
- Disable the watchers and processors in the `initializeCoco` config unless the test is about them, and
  `dispose()` every Manager in `afterEach`.
- Create a fresh seed per test. Tests share one mint, so do not depend on its prior state.
- For core and the SQLite adapters, import new integration suites from the package's
  `integration.test.ts`. The runner selects that file explicitly. IndexedDB's
  [Vitest configuration](packages/indexeddb/vitest.config.ts) discovers `src/test/**/*.test.ts`.
- Run `bun run test:integration <package> -t '<your test name>'` for each applicable package in
  the table above and confirm the intended test runs and passes.

### Running a single test

```bash
bun run --filter='@cashu/coco-core' test -- test/unit/Manager.test.ts
bun run --filter='@cashu/coco-core' test -- -t "initializeCoco" test/unit/Manager.test.ts
bun run test:integration sqlite3 -t 'melt quote'
```

## Security fixes

When a task involves a vulnerability or an uncoordinated security fix, do not
describe the exploit in depth in anything public: PR titles or bodies, commit
messages, review comments, or code comments. Keep the public summary high-level
(state that a security issue was fixed) and leave out reproduction steps, proofs
of concept, root-cause specifics, and attack paths.

Until a fix has been released and disclosure has been coordinated, send the
detailed write-up to the security contact listed under
[Reporting a Vulnerability](SECURITY.md#reporting-a-vulnerability) in `SECURITY.md`.

## AI-assisted contributions

We encourage AI use and AI-assisted contributions, especially to improve code
quality, strengthen tests, and support code review.

A human must remain in the loop and take responsibility for every submission:

- Review and understand every change. Be prepared to explain the implementation
  and how it fits the existing code.
- Verify claims, run relevant checks, and report what you tested and any
  limitations.
- Review and edit AI-assisted PR descriptions, issues, discussions, and review
  comments before posting. Keep them concise, accurate, and relevant.
- Submit work that is ready for human review. Use AI to help with investigation
  and validation, and check its results before asking maintainers to review.

Do not use unattended AI agents to submit pull requests, issues, or comments
without human review. Automated spam and repeated low-effort submissions consume
maintainer time and may be closed or removed. Repeated disregard for these
expectations may lead to contribution restrictions.

## Pull request expectations

- Keep each PR to one logical change and mention follow-up work separately
- Explain the problem and fix briefly
- Update documentation when public behavior changes and leave generated `dist/` files out of the diff
- In the PR template's Tests section, report verification, name the integration tests you added
  and justify each unit test
- Add screenshots when a PR changes UI or docs visuals

Use concise, conventional commit-style titles, and prefer adding a scope when the
affected package or area is clear:

- `feat:` new functionality
- `fix:` bug fixes
- `docs:` documentation changes
- `refactor:` code cleanup without behavior changes
- `test:` test changes
- `chore:` maintenance work

We commonly use scoped messages such as:

- `fix(core): prevent duplicate quote sync`
- `feat(react): add wallet provider reset hook`
- `docs(docs): clarify adapter setup`

If a change spans the whole repository rather than one package, an unscoped title
like `chore: update release workflow` is fine.

## Coding standards

Before implementing or reviewing changes, use [CODING_STANDARDS.md](CODING_STANDARDS.md) for coding
conventions, package boundaries, transaction rules and behavioral guarantees.

## Testing expectations

We use `bun:test` across most packages, plus Vitest for some adapter coverage.
Use the [behavior testing standards](CODING_STANDARDS.md#test-behavior) to choose meaningful coverage
and handle asynchronous behavior. Core invokes listeners synchronously, and asynchronous listener
work can outlive the publishing command. In tests, subscribe before triggering the command and
await the specific event, follow-up work or owner drain you need to assert. Keep assertions in
the test body so listener failure isolation cannot hide a failed check.

Run `bun run test:coverage:core` for core unit coverage and `bun run test:integration core --coverage`
for core integration coverage, written to `packages/core/coverage/integration/lcov.info`. Codecov
combines both, so integration coverage counts. Core unit and integration coverage use
`scripts/scope-core-coverage.ts` to report only core source, excluding generated `dist/` output and
other workspace packages imported by the tests. Adapter behavior can still be exercised by core
tests; adapter coverage belongs in separate adapter reports.

Use the affected package's test layout and runner. Core uses `test/unit` and `test/integration`.
Prefer Bun `mock()` for spies and doubles in Bun tests.

## Releases and versioning

Published packages are versioned with Changesets. If your PR changes runtime
behavior, public types, package exports, or documentation for a published package,
you should usually add a changeset with `bunx changeset` unless a maintainer tells you otherwise.

The Changesets v3 CLI needs Node `^22.11 || ^24 || >=26`, including when invoked
with `bunx`. See [release prerequisites](RELEASING.md#prerequisites) for publishing
requirements and migration of existing RC branches.

For repository contract changes, choose the changeset bump using the
[compatibility policy](packages/core/README.md#repository-compatibility). Put required adapter migration
notes in the changeset: name the affected interfaces, implementation changes, and persistence migration
(or state that none is needed). Update the supplied adapters and relevant conformance coverage together
with each contract change.

Stable and prerelease npm publishes validate and publish the tagged commit.
Package versions and changelogs must be committed before the GitHub Release is
published. See `RELEASING.md` for the maintainer release checklist.
