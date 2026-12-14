import { afterEach, describe, expect, test } from 'bun:test';
import { openStream } from '../helpers/resource-events.js';
import { PaymentRequest } from '@cashu/cashu-ts';
import { Amount } from '@cashu/coco-core';

import type {
  ExecuteSendOperationResponse,
  ReceiveOperationDocument,
  SendOperationDocument,
  SendResultDocument,
} from '../../src/v1/http.js';
import {
  cleanupWalletHarnesses,
  startWalletHarness,
  type WalletHarness,
} from '../helpers/v1-wallet.js';

// Explicit opt-in keeps the default Cocod suite independent of Docker. Use the repository's
// mintd image with fakewallet, immediate quote payment and 100ppk (or zero for CUSTOM_UNIT).
const mintUrl = process.env.COCOD_TEST_MINT_URL;
const unit = process.env.CUSTOM_UNIT ?? 'sat';
const fee = process.env.CUSTOM_UNIT ? 0 : 1;

afterEach(cleanupWalletHarnesses);

async function document<T = Record<string, unknown>>(response: Response, status = 200): Promise<T> {
  const body = await response.json();
  expect({ status: response.status, body }).toMatchObject({ status });
  return body as T;
}

async function fund(harness: WalletHarness) {
  await harness.manager.mint.addMint(harness.mint.url, { trusted: true });
  const before = await harness.manager.wallet.balances.total({ units: [unit] });
  const quote = await harness.manager.quotes.mint.create({
    mintUrl: harness.mint.url,
    amount: { amount: '64', unit },
    method: 'bolt11',
  });
  const operation = await harness.manager.ops.mint.prepare({
    quote: { mintUrl: harness.mint.url, method: 'bolt11', quoteId: quote.quoteId },
    amount: '64',
  });
  let result = await harness.manager.ops.mint.execute(operation.id);
  for (let attempt = 0; result.state !== 'finalized' && attempt < 30; attempt++) {
    await Bun.sleep(100);
    result = await harness.manager.ops.mint.refresh(operation.id);
    if (result.state === 'pending') result = await harness.manager.ops.mint.execute(operation.id);
  }
  expect(result.state).toBe('finalized');
  expect((await harness.manager.wallet.balances.total({ units: [unit] })).total).toEqual(
    before.total.add(64),
  );
}

function assertSafe(value: unknown) {
  const json = JSON.stringify(value);
  for (const field of ['token', 'proofs', 'secret', 'C', 'outputData', 'inputProofSecrets']) {
    expect(json).not.toContain(`"${field}":`);
  }
}

async function prepare(harness: WalletHarness, body: unknown) {
  const operation = await document<SendOperationDocument>(
    await harness.call('POST', '/v1/operations/send', { body }),
    201,
  );
  expect(operation.state).toBe('prepared');
  assertSafe(operation);
  return operation;
}

async function execute(harness: WalletHarness, operation: SendOperationDocument) {
  const path = `/v1/operations/send/${operation.id}/execute`;
  const options = { body: {}, headers: { 'Idempotency-Key': `execute-${operation.id}` } };
  const response = await harness.call('POST', path, options);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const executed = await document<ExecuteSendOperationResponse>(response);
  expect(executed.operation.state).toBe('pending');
  assertSafe(executed.operation);
  const replay = await harness.call('POST', path, options);
  expect(replay.headers.get('cache-control')).toBe('no-store');
  expect(await document<ExecuteSendOperationResponse>(replay)).toEqual(executed);
  const result = await harness.call('GET', `/v1/operations/send/${operation.id}/result`);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await document<SendResultDocument>(result)).toEqual(executed.result);
  return executed.result.token;
}

async function receive(harness: WalletHarness, token: string, netAmount: number) {
  await harness.manager.mint.addMint(harness.mint.url, { trusted: true });
  const prepared = await document<ReceiveOperationDocument>(
    await harness.call('POST', '/v1/operations/receive', { body: { token } }),
    201,
  );
  expect(prepared).toMatchObject({ state: 'prepared', unit, fee: String(fee) });
  assertSafe(prepared);
  const listed = await document<{ items: ReceiveOperationDocument[] }>(
    await harness.call('GET', '/v1/operations/receive/prepared?offset=0&limit=1'),
  );
  expect(listed.items).toMatchObject([
    { id: prepared.id, state: 'prepared', amount: prepared.amount, fee: prepared.fee },
  ]);
  assertSafe(listed);
  const path = `/v1/operations/receive/${prepared.id}`;
  const options = { headers: { 'Idempotency-Key': `receive-${prepared.id}` } };
  const finalized = await document<ReceiveOperationDocument>(
    await harness.call('POST', `${path}/execute`, options),
  );
  expect(finalized).toMatchObject({ state: 'finalized', unit });
  assertSafe(finalized);
  expect(
    await document<ReceiveOperationDocument>(
      await harness.call('POST', `${path}/execute`, options),
    ),
  ).toEqual(finalized);
  expect(await document(await harness.call('GET', path))).toMatchObject({
    id: finalized.id,
    state: 'finalized',
    amount: finalized.amount,
    fee: finalized.fee,
  });
  expect(await document(await harness.call('POST', `${path}/refresh`))).toMatchObject({
    id: finalized.id,
    state: 'finalized',
  });
  expect(
    await document(await harness.call('GET', '/v1/operations/receive/in-flight')),
  ).toMatchObject({ items: [] });
  expect((await harness.manager.wallet.balances.total({ units: [unit] })).total).toEqual(
    Amount.from(netAmount),
  );
  expect(await harness.manager.history.getPaginatedHistory()).toContainEqual(
    expect.objectContaining({ type: 'receive', operationId: prepared.id }),
  );
  const invalid = await harness.call('POST', `${path}/cancel`);
  expect(await document(invalid, 409)).toMatchObject({
    error: { code: 'invalid_operation_state' },
  });
}

describe.skipIf(!mintUrl)('v1 funded transfers with real Mint, core and SQLite', () => {
  test('a lost Send preparation retains its reservation and ID when the replay store fills', async () => {
    const sender = await startWalletHarness({ mintUrl });
    // Two independent 64-unit proofs make a duplicate reservation possible.
    await fund(sender);
    await fund(sender);
    const prepareSend = () =>
      sender.call('POST', '/v1/operations/send', {
        body: { amount: '64', unit },
        headers: { 'Idempotency-Key': 'send-once' },
      });
    const lost = await prepareSend();
    expect(lost.status).toBe(201);
    await lost.body?.cancel();
    const prepared = async () =>
      document<{ items: SendOperationDocument[] }>(
        await sender.call('GET', '/v1/operations/send/prepared'),
      );
    const first = await prepared();
    expect(first.items).toHaveLength(1);
    const register = (index: number) =>
      sender.call('POST', '/v1/mints', {
        body: { mintUrl },
        headers: { 'Idempotency-Key': `register-${index}` },
      });
    // The initial Send occupies one of the daemon's 1,024 slots.
    for (let i = 1; i < 1024; i++) {
      const response = await register(i);
      if (!response.ok) throw new Error(`Registration ${i} failed with HTTP ${response.status}`);
      await response.arrayBuffer();
    }
    expect(await document(await register(1024), 503)).toMatchObject({
      error: { code: 'idempotency_capacity_exceeded', retryable: true },
    });
    const replay = await document<SendOperationDocument>(await prepareSend(), 201);
    expect(replay.id).toBe(first.items[0]!.id);
    expect(await prepared()).toEqual(first);
    const balance = await sender.manager.wallet.balances.total({ units: [unit] });
    expect(balance.reserved.toString()).toBe('64');
    expect(balance.spendable.toString()).toBe('64');
  }, 30_000);

  test.each([false, true])(
    'Send -> token -> Receive (forceSwap=%s)',
    async (forceSwap) => {
      const sender = await startWalletHarness({ mintUrl });
      const receiver = await startWalletHarness({ mintUrl });
      await fund(sender);
      const stream = await openStream(sender);
      const amount = forceSwap ? 16 : 64;
      const prepared = await prepare(sender, { amount: String(amount), unit, forceSwap });
      expect(prepared).toMatchObject({
        mintUrl,
        amount: String(amount),
        needsSwap: forceSwap,
        fee: String(forceSwap ? fee : 0),
      });
      const token = await execute(sender, prepared);
      // Inspect the actual frames before any client parsing could strip fields.
      let pending = false;
      let balance = false;
      while (!pending || !balance) {
        const frame = await stream.frame();
        if (frame === null) throw new Error('Stream closed before Send notifications');
        if (!frame.startsWith('data: ')) continue;
        expect(frame).not.toContain(token);
        const event = JSON.parse(frame.slice(6));
        assertSafe(event);
        if (event.type === 'balance.updated') balance = true;
        if (
          event.type === 'history.updated' &&
          event.data.operationId === prepared.id &&
          event.data.state === 'pending'
        )
          pending = true;
      }
      await receive(receiver, token, amount - fee);
      const refreshed = await document<SendOperationDocument>(
        await sender.call('POST', `/v1/operations/send/${prepared.id}/refresh`),
      );
      expect(refreshed.state).toBe('finalized');
      assertSafe(refreshed);
      expect((await sender.manager.wallet.balances.total({ units: [unit] })).total).toEqual(
        Amount.from(64 - amount - (forceSwap ? fee : 0)),
      );
      expect(await sender.manager.history.getPaginatedHistory()).toContainEqual(
        expect.objectContaining({ type: 'send', operationId: prepared.id }),
      );

      await sender.readOnlyCredential();
      expect((await sender.call('GET', `/v1/operations/send/${prepared.id}`)).status).toBe(200);
      for (const [method, suffix] of [
        ['GET', 'result'],
        ['POST', 'execute'],
      ] as const) {
        const forbidden = await sender.call(
          method,
          `/v1/operations/send/${prepared.id}/${suffix}`,
          {
            headers: { 'Idempotency-Key': `execute-${prepared.id}` },
          },
        );
        expect(forbidden.headers.get('cache-control')).toBe('no-store');
        expect(await document(forbidden, 403)).toMatchObject({ error: { code: 'forbidden' } });
      }
    },
    30_000,
  );

  test.each([false, true])(
    'in-band Payment Request preserves receiver net value (amountless=%s)',
    async (amountless) => {
      const sender = await startWalletHarness({ mintUrl });
      const receiver = await startWalletHarness({ mintUrl });
      await fund(sender);
      // A fixed net request of 63 sat can use the existing 64-sat proof directly at 100ppk.
      // The amountless 16-unit request requires a swap and funds the receiver's input fee.
      const target = amountless ? 16 : 64 - fee;
      const request = new PaymentRequest({
        transport: [],
        id: 'http-payment',
        amount: amountless ? undefined : target,
        unit,
        mints: [mintUrl!],
      }).toEncodedRequest();
      const evaluation = await document(
        await sender.call('POST', '/v1/payment-requests/evaluate', { body: { request } }),
      );
      expect(evaluation).toMatchObject({
        unit,
        transport: { type: 'inband' },
        payableMints: [mintUrl],
      });
      const prepared = await prepare(sender, {
        source: { type: 'payment-request', request },
        ...(amountless ? { amount: String(target), unit } : {}),
      });
      expect(prepared).toMatchObject({
        mintUrl,
        amount: String(target + fee),
        needsSwap: amountless,
        fee: String(amountless ? fee : 0),
      });
      const token = await execute(sender, prepared);
      const decoded = await sender.manager.wallet.decodeToken(token);
      expect(decoded.unit).toBe(unit);
      expect(decoded.proofs.reduce((sum, proof) => sum + proof.amount.toNumber(), 0)).toBe(
        target + fee,
      );
      await receive(receiver, token, target);
    },
    30_000,
  );

  test('cancel releases reservations, Receive cancel leaves token spendable, and Send reclaim recovers it', async () => {
    const sender = await startWalletHarness({ mintUrl });
    const receiver = await startWalletHarness({ mintUrl });
    await fund(sender);
    await receiver.manager.mint.addMint(mintUrl!, { trusted: true });
    const first = await prepare(sender, { amount: '16', unit });
    const unavailable = await sender.call('GET', `/v1/operations/send/${first.id}/result`);
    expect(unavailable.headers.get('cache-control')).toBe('no-store');
    expect(await document(unavailable, 409)).toMatchObject({
      error: { code: 'operation_result_not_available' },
    });
    expect(
      await document(await sender.call('POST', `/v1/operations/send/${first.id}/cancel`)),
    ).toMatchObject({ state: 'rolled_back' });
    expect((await sender.manager.wallet.balances.total({ units: [unit] })).spendable).toEqual(
      Amount.from(64),
    );
    const second = await prepare(sender, { amount: '16', unit, forceSwap: true });
    const token = await execute(sender, second);
    const incoming = await document<ReceiveOperationDocument>(
      await receiver.call('POST', '/v1/operations/receive', { body: { token } }),
      201,
    );
    expect(
      await document(await receiver.call('POST', `/v1/operations/receive/${incoming.id}/cancel`)),
    ).toMatchObject({ state: 'rolled_back' });
    expect((await receiver.manager.wallet.balances.total({ units: [unit] })).total).toEqual(
      Amount.zero(),
    );
    expect(
      await document(await sender.call('POST', `/v1/operations/send/${second.id}/reclaim`)),
    ).toMatchObject({ state: 'rolled_back' });
    expect((await sender.manager.wallet.balances.total({ units: [unit] })).spendable).toEqual(
      Amount.from(64 - 2 * fee),
    );
    expect(await document(await sender.call('GET', '/v1/operations/send/in-flight'))).toMatchObject(
      { items: [] },
    );
  }, 30_000);
});
