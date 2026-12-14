import { expect, test } from 'bun:test';

import {
  IdempotencyCapacityError,
  IdempotencyKeyConflictError,
  ProcessLocalIdempotency,
  REPLAY_WINDOW_SECONDS,
} from '../../src/v1/idempotency.js';
import { deferred } from '../helpers/deferred.js';

test('removes failed idempotency commands so the same key can retry', async () => {
  const idempotency = new ProcessLocalIdempotency();
  let attempts = 0;
  const operation = () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error('temporary failure');
    }
    return 'accepted';
  };

  await expect(idempotency.execute('retry-key', { action: 'start' }, operation)).rejects.toThrow(
    'temporary failure',
  );
  await expect(idempotency.execute('retry-key', { action: 'start' }, operation)).resolves.toBe(
    'accepted',
  );
  expect(attempts).toBe(2);
});

test('keeps pending commands bounded without evicting their replay records', async () => {
  let now = 0;
  const idempotency = new ProcessLocalIdempotency(1, () => now);
  const completion = deferred<string>();
  const first = idempotency.execute('first', { action: 'start' }, () => completion.promise);

  await expect(
    idempotency.execute('second', { action: 'stop' }, () => 'second result'),
  ).rejects.toBeInstanceOf(IdempotencyCapacityError);

  const window = REPLAY_WINDOW_SECONDS * 1000;
  now = window * 2;
  const joined = idempotency.execute('first', { action: 'start' }, () => 'duplicate');
  await expect(idempotency.execute('second', {}, () => 'second result')).rejects.toBeInstanceOf(
    IdempotencyCapacityError,
  );
  completion.resolve('first result');
  await expect(joined).resolves.toBe('first result');
  await expect(first).resolves.toBe('first result');
  now += window - 1;
  await expect(idempotency.execute('second', {}, () => 'second result')).rejects.toBeInstanceOf(
    IdempotencyCapacityError,
  );
  await expect(idempotency.execute('first', {}, () => 'conflict')).rejects.toBeInstanceOf(
    IdempotencyKeyConflictError,
  );
  await expect(idempotency.execute('first', { action: 'start' }, () => 'duplicate')).resolves.toBe(
    'first result',
  );
  now++;
  await expect(
    idempotency.execute('second', { action: 'stop' }, () => 'second result'),
  ).resolves.toBe('second result');
});

test('expiry applies to the same key even when there is spare capacity', async () => {
  let now = 0;
  const store = new ProcessLocalIdempotency(2, () => now);
  await store.execute('key', {}, () => 'original');
  now += REPLAY_WINDOW_SECONDS * 1000;
  await expect(store.execute('key', {}, () => 'fresh')).resolves.toBe('fresh');
});
