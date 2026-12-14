import { expect } from 'bun:test';
import {
  resourceEventSchema,
  type ResourceEventDocument,
} from '../../src/v1/resources/event-schemas.js';
import { addWalletCleanup, type WalletHarness } from './v1-wallet.js';

export async function openStream(harness: WalletHarness) {
  const response = await harness.call('GET', '/v1/events');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-request-id')).toBeTruthy();
  const reader = response.body!.getReader();
  addWalletCleanup(() => reader.cancel());
  const decoder = new TextDecoder();
  let buffer = '';
  const frame = async (): Promise<string | null> => {
    while (!buffer.includes('\n\n')) {
      const { done, value } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf('\n\n');
    const result = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return result;
  };
  expect(await frame()).toBe(': connected');
  return {
    frame,
    event: async (type: ResourceEventDocument['type']) => {
      for (;;) {
        const next = await frame();
        if (next === null) throw new Error(`stream ended before ${type}`);
        if (!next.startsWith('data: ')) continue;
        const raw = JSON.parse(next.slice(6));
        const event = resourceEventSchema.parse(raw);
        expect(raw).toEqual(event);
        if (event.type === type) return event;
      }
    },
    end: async () => {
      while ((await frame()) !== null) {
        /* drain buffered frames */
      }
    },
  };
}
