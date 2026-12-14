import { expect, test } from 'bun:test';
import { resourceEventSchema } from '../../src/v1/resources/event-schemas.js';

test('event schemas accept additive fields and reject invalid timestamps and malformed identities', () => {
  const event = {
    type: 'operation.updated',
    timestamp: '2026-10-29T00:00:00.000Z',
    data: { operationType: 'send', mintUrl: 'https://mint.example.com', operationId: 'op-1' },
  } as const;
  expect(
    resourceEventSchema.parse({
      ...event,
      newField: true,
      data: { ...event.data, extra: 'ignored' },
    }),
  ).toEqual(event);
  for (const invalid of [
    { ...event, timestamp: 'not-a-date' },
    { ...event, type: 'unknown' },
    { ...event, data: { ...event.data, operationId: '' } },
    { ...event, data: { ...event.data, mintUrl: 'file:///mint' } },
  ])
    expect(() => resourceEventSchema.parse(invalid)).toThrow();
});
