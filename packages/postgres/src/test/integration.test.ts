import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { runIntegrationTests, type IntegrationTestRunner } from '@cashu/coco-adapter-tests';
import { ConsoleLogger } from '@cashu/coco-core';
import { useRepositories } from './harness.ts';

const mintUrl = process.env.MINT_URL;
if (!mintUrl) throw new Error('MINT_URL is required for PostgreSQL integration tests');
if (!process.env.POSTGRES_URL)
  throw new Error('POSTGRES_URL is required for PostgreSQL integration tests');

const level = process.env.TEST_LOG_LEVEL;
const logger =
  level === 'error' || level === 'warn' || level === 'info' || level === 'debug'
    ? new ConsoleLogger('postgres-integration', { level })
    : undefined;

// Migrate once for this file. Each fixture verifies the schema and owns a fresh Wallet and pool.
const { createRepositories } = useRepositories('Bun.SQL');
runIntegrationTests(
  {
    createRepositories,
    mintUrl,
    customUnit: process.env.CUSTOM_UNIT,
    logger,
    suiteName: 'PostgreSQL Integration Tests',
  },
  {
    describe,
    it,
    beforeEach,
    afterEach,
    expect: expect as unknown as IntegrationTestRunner['expect'],
  },
);
