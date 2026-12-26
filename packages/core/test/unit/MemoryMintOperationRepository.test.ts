import { describe, expect, it } from 'bun:test';
import { runMintOperationRepositoryContract } from '@cashu/coco-adapter-tests';
// build:test:core builds both packages. Use that same core instance for the contract's
// QuoteIdentityConflictError check, which compares constructors across the two packages.
import { MemoryRepositories } from '../../dist/index.js';

runMintOperationRepositoryContract(
  {
    createRepositories: async () => ({
      repositories: new MemoryRepositories(),
      dispose: async () => {},
    }),
  },
  { describe, it, expect },
);
