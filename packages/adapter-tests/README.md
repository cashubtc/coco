# @cashu/coco-adapter-tests

This package exports reusable test helpers that verify whether a storage adapter
conforms to the `Repositories` contract from `@cashu/coco-core`.

Use matching releases of core and this package, and run the relevant suites against your actual
backend before expanding your adapter's supported Coco version range. See the
[repository compatibility policy](../core/README.md#repository-compatibility) for upgrade guarantees.

## Install

```bash
npm install -D @cashu/coco-adapter-tests @cashu/coco-core
```

## Usage

Install the package as a devDependency inside an adapter package and wire the
contract suites into your test runner:

```ts
import { describe, it, expect } from 'bun:test';
import {
  runRepositoryTransactionContract,
  runKeypairAllocationContract,
  runProofRepositoryContract,
  runAuthSessionRepositoryContract,
} from '@cashu/coco-adapter-tests';
import { MyAdapterRepositories } from './src';

runRepositoryTransactionContract(
  {
    createRepositories: async () => {
      const repositories = new MyAdapterRepositories(options);
      await repositories.init();
      return {
        repositories,
        dispose: async () => repositories.close?.(),
      };
    },
  },
  { describe, it, expect },
);

runAuthSessionRepositoryContract(
  {
    createRepositories: async () => {
      const repositories = new MyAdapterRepositories(options);
      await repositories.init();
      return {
        repositories,
        dispose: async () => repositories.close?.(),
      };
    },
  },
  { describe, it, expect },
);

runKeypairAllocationContract(
  {
    createRepositories: createFreshRepositories,
    // Returns { first, second, dispose } using one physical store and independent roots.
    createSharedRepositories: createTwoRootsForOneStore,
  },
  { describe, it, expect },
);

runProofRepositoryContract(
  { createRepositories: createFreshRepositories },
  { describe, it, expect },
);
```

The factory is responsible for providing a fresh, isolated repositories
instance for every test and for cleaning up via `dispose()`.

### Proof persistence and restarts

`runProofRepositoryContract` exercises `ProofRepository.saveProofs` and the proof read paths
with public Cashu v3 fixtures. Persist the full optional `CoreProof.spend_info` object, including
tree leaves, in the same transaction as the proof. A nullable `spendInfoJson` column or an
equivalent JSON value works. Leave it absent on legacy proofs. Preserve
`SerializedOutput.spendInfo` in all operation plans, including Send reclaim and both Melt plans.
Treat both fields as private key material.

For a persistent backend, have the factory return `{ repositories, reopen, dispose }`.
`reopen()` closes the active connection, initializes a new root on the same store and returns
that root. The combined restart case calls it twice. Keep the store until `dispose()` closes
the latest root and cleans up. An in-memory implementation can omit `reopen` to test reads on
the original root. The suite checks transaction rollback and signs a Swap after reloading the
plan, the proof, and both in sequence. It needs no running mint.

### Transaction contracts

Transaction contract options:

- `createSharedRepositories` supplies two independent roots for one physical store and enables
  cross-root writer contention coverage.
- `createIsolationRepositories` supplies independent transaction/root-operation actors when an
  adapter's ambient transaction context cannot represent a concurrent same-root call.
- `holdTransactionOpen` adapts the release promise for stores such as IndexedDB that otherwise
  auto-close a transaction while the contract deliberately holds it open.
- `testConcurrentRootOperationIsolation` enables root-operation isolation cases.
- `testWriterOwnershipAtEntry` verifies that a conflicting writer either waits or reports a typed
  transient conflict before its callback runs. It requires `createSharedRepositories`.

- `runRepositoryTransactionContract()` verifies transactional behavior across the
  repository set, including grouped keypair and high-water-mark writes.
- `runKeypairAllocationContract()` exercises real keypair allocation for purpose isolation, concurrency,
  transactional rollback, committed-key deletion behavior, exhaustion, and—when
  `createSharedRepositories` is supplied—coordination between independent roots sharing one
  physical store.
- `allocateKeypairForTest(repositories, purpose)` generates a deterministic key through key management
  on an initialized adapter. It creates and disposes its Coco Session without starting background
  watchers. For a Mint Quote key, a fixture mint reads the public key from a locked BOLT11
  request and declines the quote. The helper looks up that exact committed key on the adapter.
- `openKeypairAllocatorForTest(repositories)` keeps that Coco Session open and returns `allocate` and
  `dispose`. Open it before a test holds storage locks, because session startup also uses storage.
- `runAuthSessionRepositoryContract()` verifies the NUT-21/22 auth session
  persistence contract.
- `runMintQuoteRepositoryContract()` checks that root and transaction-scoped `upsertMintQuote`
  calls persist `amountPaid`, `amountIssued` and `remoteUpdatedAt` together. It also checks that
  BOLT11 state and pending quote selection follow the amounts even when the supplied state differs.
- `runKeysetRepositoryContract()` verifies immutable key storage, empty-key backfilling,
  metadata replacement including `finalExpiry`, concurrent metadata/key writes, and transaction
  rollback. Supply
  `createSharedRepositories` to exercise independent roots sharing one physical store.
