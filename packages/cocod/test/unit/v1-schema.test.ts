import { expect, test } from 'bun:test';

import { initializeWalletRequestSchema, lifecycleStatusSchema } from '../../src/v1/schema.js';
import { amount, positiveAmount } from '../../src/v1/schema-nodes.js';

test('lifecycle documents reject inconsistent Wallet state and noncanonical timestamps', () => {
  const cocoSession = { state: 'stopped', startedAt: null, lastFailure: null };
  expect(() =>
    lifecycleStatusSchema.parse({
      daemon: { version: '0.0.17', interfaceVersion: '1' },
      wallet: null,
      seedAccess: { state: 'available', requiresPassphrase: false },
      cocoSession,
    }),
  ).toThrow();
  expect(() =>
    lifecycleStatusSchema.parse({
      daemon: { version: '0.0.17', interfaceVersion: '1' },
      wallet: { configuredAt: '2026-08-16T00:00:00Z' },
      seedAccess: { state: 'available', requiresPassphrase: false },
      cocoSession,
    }),
  ).toThrow();
});

test('decimal amounts preserve precision within the unsigned 64-bit range', () => {
  for (const value of ['1', '9007199254740993', '18446744073709551615']) {
    expect(positiveAmount.parse(value)).toBe(value);
  }
  expect(amount.parse('0')).toBe('0');
  expect(() => positiveAmount.parse('0')).toThrow();
  for (const value of [1, '-1', '01', '1.1', '1e3', '18446744073709551616']) {
    expect(() => amount.parse(value)).toThrow();
  }
});

test('requests reject unknown fields and response projections drop them at every level', () => {
  expect(() => initializeWalletRequestSchema.parse({ mnemonic: 'unexpected' })).toThrow();
  const status = {
    daemon: { version: '0.0.17', interfaceVersion: '1' },
    wallet: null,
    seedAccess: null,
    cocoSession: { state: 'stopped', startedAt: null, lastFailure: null },
  } as const;
  expect(
    lifecycleStatusSchema.parse({
      ...status,
      daemon: { ...status.daemon, newField: true },
      other: 42,
    }),
  ).toEqual(status);
});
