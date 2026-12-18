import { describe, it, beforeEach, afterEach, expect } from 'vitest';
import { runIntegrationTests } from '@cashu/coco-adapter-tests';
import { IndexedDbRepositories } from '../index.ts';
import { ConsoleLogger, type Logger } from '@cashu/coco-core';

const mintUrl = import.meta.env.VITE_MINT_URL || 'http://localhost:3338';
const customUnit = import.meta.env.VITE_CUSTOM_UNIT;

if (!mintUrl) {
  throw new Error('VITE_MINT_URL is not set');
}

function getTestLogger(): Logger | undefined {
  const logLevel = import.meta.env.VITE_TEST_LOG_LEVEL;
  if (logLevel && ['error', 'warn', 'info', 'debug'].includes(logLevel)) {
    return new ConsoleLogger('indexeddb-integration', {
      level: logLevel as 'error' | 'warn' | 'info' | 'debug',
    });
  }
  return undefined;
}

let dbCounter = 0;

async function createRepositories() {
  // Use unique database name for each test to avoid conflicts
  const dbName = `coco_cashu_test_${Date.now()}_${dbCounter++}`;
  const open = async () => {
    const repositories = new IndexedDbRepositories({ name: dbName });
    await repositories.init();
    return repositories;
  };
  let repositories = await open();
  return {
    repositories,
    reopen: async () => {
      repositories.db.close();
      repositories = await open();
      return repositories;
    },
    // Shared suites can dispose storage before their Manager. Only reopen() closes a
    // connection explicitly, after shutdown. Playwright discards the ephemeral databases.
    dispose: async () => {},
  };
}

runIntegrationTests(
  {
    createRepositories,
    mintUrl,
    customUnit,
    logger: getTestLogger(),
    suiteName: 'IndexedDB Integration Tests',
  },
  { describe, it, beforeEach, afterEach, expect },
);
