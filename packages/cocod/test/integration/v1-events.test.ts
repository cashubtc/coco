import { createV1Client, requestBolt11Receive, watchHistory } from '../../src/cli-shared.js';
import { afterEach, expect, test } from 'bun:test';
import {
  resourceEventSchema,
  type ResourceEventDocument,
} from '../../src/v1/resources/event-schemas.js';
import { createResourceEventStream, EVENT_BUFFER_LIMIT } from '../../src/v1/resources/events.js';
import { startWalletHarness, cleanupWalletHarnesses } from '../helpers/v1-wallet.js';

import { openStream } from '../helpers/resource-events.js';

afterEach(cleanupWalletHarnesses);

test('raw authenticated HTTP streams committed Mint, Quote, Operation and history invalidations', async () => {
  const harness = await startWalletHarness({ eventKeepAliveIntervalMs: 60_000 });
  const stream = await openStream(harness);
  const registered = await harness.call('POST', '/v1/mints', {
    body: { mintUrl: harness.mint.url, trusted: true },
  });
  expect(registered.status).toBe(200);
  await registered.json();
  expect(await stream.event('mint.updated')).toMatchObject({ data: { mintUrl: harness.mint.url } });
  const created = await harness.call('POST', '/v1/quotes/mint', {
    body: { method: 'bolt11', amount: '5', mintUrl: harness.mint.url },
  });
  expect(created.status).toBe(201);
  const quote = (await created.json()) as { quoteId: string };
  expect(await stream.event('quote.updated')).toMatchObject({
    data: {
      quoteType: 'mint',
      mintUrl: harness.mint.url,
      method: 'bolt11',
      quoteId: quote.quoteId,
    },
  });
  const prepared = await harness.call('POST', '/v1/operations/mint', {
    body: { mintUrl: harness.mint.url, quoteId: quote.quoteId, amount: '5' },
  });
  expect(prepared.status).toBe(201);
  const operation = (await prepared.json()) as { id: string };
  // History and operation notifications can arrive in either order. Both refer to committed rows.
  const observed = new Map<string, ResourceEventDocument>();
  while (!observed.has('history.updated') || !observed.has('operation.updated')) {
    const frame = await stream.frame();
    if (frame === null) throw new Error('stream ended before operation notifications');
    if (!frame.startsWith('data: ')) continue;
    const raw = JSON.parse(frame.slice(6));
    const event = resourceEventSchema.parse(raw);
    expect(raw).toEqual(event);
    observed.set(event.type, event);
  }
  expect(observed.get('operation.updated')).toMatchObject({
    data: { operationType: 'mint', operationId: operation.id, mintUrl: harness.mint.url },
  });
  const history = observed.get('history.updated')!;
  expect(history).toMatchObject({ data: { type: 'mint', operationId: operation.id, amount: '5' } });
  if (history.type !== 'history.updated') throw new Error('missing history');
  const read = await harness.call('GET', `/v1/history/${encodeURIComponent(history.data.id)}`);
  const storedHistory = (await read.json()) as typeof history.data;
  const { createdAt, updatedAt, ...identityAndState } = history.data;
  expect(storedHistory).toMatchObject(identityAndState);
  // SQLite persists these timestamps in seconds; live projections retain milliseconds.
  expect(Date.parse(storedHistory.createdAt)).toBe(
    Math.floor(Date.parse(createdAt) / 1_000) * 1_000,
  );
  expect(Date.parse(storedHistory.updatedAt)).toBe(
    Math.floor(Date.parse(updatedAt) / 1_000) * 1_000,
  );
  const stopped = await harness.call('POST', '/v1/admin/session/stop', { body: {} });
  expect([200, 202]).toContain(stopped.status);
  await stopped.json();
  await harness.runtime.stopSession();
  await stream.end();
  const reconnect = await harness.call('GET', '/v1/events');
  expect(reconnect.status).toBe(503);
  expect(reconnect.headers.get('content-type')).toContain('application/json');
  expect(reconnect.headers.get('cache-control')).toBe('no-store');
  expect(await reconnect.json()).toMatchObject({ error: { code: 'session_stopped' } });
});

test('rotating the stored credential closes an existing HTTP stream and rejects the old credential', async () => {
  const harness = await startWalletHarness({ eventKeepAliveIntervalMs: 10 });
  const stream = await openStream(harness);
  const replacement = await harness.rotate();
  await stream.end();
  const rejected = await harness.call('GET', '/v1/events');
  expect(rejected.status).toBe(401);
  expect(rejected.headers.get('cache-control')).toBe('no-store');
  expect(await rejected.json()).toMatchObject({ error: { code: 'unauthenticated' } });
  const accepted = await harness.call('GET', '/v1/events', { credential: replacement });
  expect(accepted.status).toBe(200);
  await accepted.body!.cancel();
});

test('HTTP streams retain read-only access but close when wallet:read is removed', async () => {
  const harness = await startWalletHarness({ eventKeepAliveIntervalMs: 10 });
  const stream = await openStream(harness);
  await harness.setCapabilities(['wallet:read']);
  const readOnlyStream = await openStream(harness);
  expect(await readOnlyStream.frame()).toBe(': keep-alive');
  await harness.setCapabilities(['wallet:admin']);
  await stream.end();
  await readOnlyStream.end();
  const rejected = await harness.call('GET', '/v1/events');
  expect(rejected.status).toBe(403);
  expect(rejected.headers.get('cache-control')).toBe('no-store');
  expect(await rejected.json()).toMatchObject({ error: { code: 'forbidden' } });
});

test('a slow consumer is disconnected after a bounded number of committed Mint changes', async () => {
  const { manager, mint } = await startWalletHarness({ registerMint: true });
  // Read directly so the kernel's TCP buffer cannot drain the application queue.
  const stream = createResourceEventStream({
    manager,
    signal: new AbortController().signal,
    reauthorize: async () => true,
    keepAliveIntervalMs: 60_000,
  });
  for (let index = 0; index < EVENT_BUFFER_LIMIT; index++) {
    if (index % 2 === 0) await manager.mint.untrustMint(mint.url);
    else await manager.mint.trustMint(mint.url);
  }
  const chunks = [];
  for await (const chunk of stream) chunks.push(new TextDecoder().decode(chunk));
  expect(chunks).toHaveLength(EVENT_BUFFER_LIMIT);
  expect(chunks[0]).toBe(': connected\n\n');
  expect(chunks[1]).toContain('"type":"mint.updated"');
}, 15_000);

test('a disconnect during a credential check cannot reopen the stream', async () => {
  const { manager } = await startWalletHarness();
  const checking = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<boolean>();
  const abort = new AbortController();
  const stream = createResourceEventStream({
    manager,
    signal: abort.signal,
    keepAliveIntervalMs: 5,
    reauthorize: () => {
      checking.resolve();
      return verified.promise;
    },
  });
  const reader = stream.getReader();
  await reader.read();
  await checking.promise;
  abort.abort();
  expect((await reader.read()).done).toBe(true);
  verified.resolve(true);
  expect((await reader.read()).done).toBe(true);
});

test('CLI history watch refetches committed entries and terminates after the real Coco Session stops', async () => {
  const harness = await startWalletHarness();
  const client = createV1Client({ url: harness.url, credentialFile: harness.clientCredentialFile });
  await client.registerMint({ mintUrl: harness.mint.url, trusted: true });
  const firstEntry = Promise.withResolvers<unknown>();
  const seen: string[] = [];
  const watching = watchHistory(client, [], {
    limit: 5,
    onEntry: (entry) => {
      seen.push(entry.id);
      firstEntry.resolve(entry);
    },
    reconnectDelayMs: 0,
  });
  // Attach the rejection handler immediately so a terminal error is always owned by the test.
  const stopped = watching.catch((error: unknown) => error);
  expect(await requestBolt11Receive(client, { amount: '5', mintUrl: harness.mint.url })).toBe(
    'lnbc5fake',
  );
  expect(await firstEntry.promise).toMatchObject({
    type: 'mint',
    amount: '5',
    unit: 'sat',
    state: 'pending',
  });
  await client.stopSession();
  await harness.runtime.stopSession();
  expect(await stopped).toMatchObject({ status: 503, code: 'session_stopped' });
  expect(new Set(seen).size).toBe(1);
  expect(seen).toHaveLength(1);
  // A new watcher fails without delivering any callback after shutdown.
  await expect(
    watchHistory(client, [], {
      limit: 5,
      onEntry: () => {
        throw new Error('late history callback');
      },
      reconnectDelayMs: 0,
    }),
  ).rejects.toMatchObject({ code: 'session_stopped' });
});
