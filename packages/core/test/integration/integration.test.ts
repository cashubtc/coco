// The CI integration runner selects this entry file explicitly.
import './RequestRateLimitIntegration.test.ts';
import './BatchMintQuotes.test.ts';
import './MintTrustRefresh.test.ts';
import './SweepIntegration.test.ts';
import './PaymentRequestPlanning.test.ts';
import './PaymentRequestIntendedAmount.test.ts';
import './SendProofObservations.test.ts';
import './MixedProofStateTracking.test.ts';
import './V3Receive.test.ts';
import './V3Mint.test.ts';
import './V3Send.test.ts';
import './MintQuoteNotifications.test.ts';
import './MintSwapIntegration.test.ts';
import { describe, it, beforeEach, afterEach, expect } from 'bun:test';
import { runIntegrationTests } from '@cashu/coco-adapter-tests';
import { MemoryRepositories } from '../../repositories/memory';
import { ConsoleLogger } from '../../logging';
import type { Logger, LogLevel } from '../../logging';

const mintUrl = process.env.MINT_URL;
const customUnit = process.env.CUSTOM_UNIT;

if (!mintUrl) {
  throw new Error('MINT_URL is not set');
}

function getTestLogger(): Logger | undefined {
  const logLevel = process.env.TEST_LOG_LEVEL;
  if (logLevel && ['error', 'warn', 'info', 'debug'].includes(logLevel)) {
    return new ConsoleLogger('testnut-integration', { level: logLevel as LogLevel });
  }
  return undefined;
}

async function createRepositories() {
  const repositories = new MemoryRepositories();
  await repositories.init();
  return {
    repositories,
    dispose: async () => {
      // Memory repositories don't need cleanup
    },
  };
}

runIntegrationTests(
  {
    createRepositories,
    mintUrl,
    customUnit,
    logger: getTestLogger(),
    suiteName: 'Testnut Integration Tests',
  },
  //@ts-expect-error bun:test expect is wider than the adapter test runner shape
  { describe, it, beforeEach, afterEach, expect },
);
