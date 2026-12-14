import { afterEach, expect, test } from 'bun:test';

import { createV1Client, V1ClientError, watchHistory, receiveCashu } from '../../src/cli-shared.js';
import {
  cleanupWalletHarnesses,
  startWalletHarness,
  rolledBackSend,
  addWalletCleanup,
} from '../helpers/v1-wallet.js';

import { startTcpTestServer } from '../helpers/tcp.js';
import type { HistoryDocument } from '../../src/v1/http.js';

afterEach(cleanupWalletHarnesses);

test('let the CLI client inspect an Operation and report why it cannot be cancelled', async () => {
  const harness = await startWalletHarness();
  await harness.repositories.sendOperationRepository.create(rolledBackSend(harness.mint.url));
  const client = createV1Client({
    url: harness.url,
    credentialFile: harness.clientCredentialFile,
  });

  expect(await client.getOperation('send', 'send-rolled-back')).toMatchObject({
    id: 'send-rolled-back',
    state: 'rolled_back',
  });
  const cancelling = client.cancelOperation('send', 'send-rolled-back');
  await expect(cancelling).rejects.toBeInstanceOf(V1ClientError);
  await expect(cancelling).rejects.toMatchObject({
    status: 409,
    code: 'invalid_operation_state',
  });
  await expect(client.getOperation('melt', 'missing')).rejects.toMatchObject({
    status: 404,
    code: 'not_found',
  });
});

test('history watch coalesces repeated invalidations, refetches after reconnect and stops on a terminal error', async () => {
  const harness = await startWalletHarness();
  const entry: HistoryDocument = {
    id: 'send:one',
    type: 'send',
    source: 'operation',
    operationId: 'one',
    state: 'pending',
    mintUrl: harness.mint.url,
    unit: 'sat',
    amount: '1',
    createdAt: '2026-10-29T00:00:00.000Z',
    updatedAt: '2026-10-29T00:00:00.000Z',
  };
  const frame = JSON.stringify({
    type: 'history.updated',
    timestamp: entry.updatedAt,
    data: { ...entry, state: 'untrusted-event-state', futureField: 'ignore' },
    futureField: true,
  });
  let connections = 0;
  let reads = 0;
  const server = startTcpTestServer({
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (path === '/v1/events') {
        connections++;
        if (connections === 1)
          return new Response(
            'data: {"type":"future.event"}\n\n' + `data: ${frame}\n\n`.repeat(16),
          );
        if (connections === 2) return new Response(': connected\n\n');
        return Response.json(
          { error: { code: 'session_stopped', message: 'Stopped', retryable: false } },
          { status: 503 },
        );
      }
      if (path === '/v1/history')
        return Response.json({
          items: [connections === 1 ? entry : { ...entry, state: 'finalized' }],
          offset: 0,
          limit: 5,
        });
      if (path === '/v1/history/send:one') {
        reads++;
        return Response.json({ ...entry, futureField: true });
      }
      return new Response(null, { status: 404 });
    },
  });
  addWalletCleanup(() => server.stop(true));
  const client = createV1Client({
    url: server.url.origin,
    credentialFile: harness.clientCredentialFile,
  });
  const seen: HistoryDocument[] = [];
  await expect(
    watchHistory(client, [entry], { limit: 5, reconnectDelayMs: 0, onEntry: (e) => seen.push(e) }),
  ).rejects.toMatchObject({ code: 'session_stopped' });
  expect(seen).toEqual([{ ...entry, state: 'finalized' }]);
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(16);
  expect(connections).toBe(3);
});

test('the client validates known fields, preserves precision and never prints malformed result bodies', async () => {
  const harness = await startWalletHarness();
  const timestamp = '2026-10-29T00:00:00.000Z';
  const base = {
    id: 'receive-one',
    mintUrl: harness.mint.url,
    type: 'receive',
    unit: 'usd',
    amount: '9007199254740993',
    fee: '1',
    createdAt: timestamp,
    updatedAt: timestamp,
    extra: true,
  };
  const server = startTcpTestServer({
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/v1/operations/receive')
        return Response.json({ ...base, state: 'prepared' }, { status: 201 });
      if (path === '/v1/operations/receive/receive-one/execute')
        return Response.json({ ...base, state: 'finalized' });
      return Response.json({ token: ['sensitive-result'] });
    },
  });
  addWalletCleanup(() => server.stop(true));
  const client = createV1Client({
    url: server.url.origin,
    credentialFile: harness.clientCredentialFile,
  });
  expect(await receiveCashu(client, 'test-input')).toBe(
    'Received 9007199254740992 usd (fee: 1 usd)',
  );
  await expect(client.getOperationResult('send', 'invalid')).rejects.toMatchObject({
    message: 'Invalid SendResult response',
    cause: expect.any(Error),
  });
});
