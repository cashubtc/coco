import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { runMintSwapCoordinatorContract } from '../../../adapter-tests/src/internal/mintSwap/coordinator.ts';
import { runMintSwapTransitionContract } from '../../../adapter-tests/src/internal/mintSwap/transitions.ts';
import { describePostgres, useRepositories } from './harness.ts';

describePostgres('Bun.SQL Mint Swap composition', () => {
  const { createRepositories } = useRepositories('Bun.SQL');
  // Recovery cases replay up to twenty attempts against the live database.
  const runner = {
    describe,
    it: (name: string, work: () => Promise<void>) => it(name, work, 30000),
    expect,
    beforeEach,
    afterEach,
  };
  runMintSwapCoordinatorContract({ createRepositories, supportsReopen: true }, runner);
  runMintSwapTransitionContract({ createRepositories, supportsReopen: true }, runner);
});
