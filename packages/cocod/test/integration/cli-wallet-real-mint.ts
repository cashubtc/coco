import { afterEach, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createFakeInvoice } from 'fake-bolt11';
import { PaymentRequest } from '@cashu/cashu-ts';

import {
  createV1Client,
  OperationCommandError,
  V1ClientError,
  describePaymentRequest,
  payPaymentRequest,
  receiveCashu,
  requestBolt11Receive,
  sendCashu,
} from '../../src/cli-shared.js';
import {
  cleanupWalletHarnesses,
  addWalletCleanup,
  startWalletHarness,
  type WalletHarness,
} from '../helpers/v1-wallet.js';

import { startTcpTestServer } from '../helpers/tcp.js';

// Run against an isolated mintd with immediate fakewallet payment and 100ppk input fees.
// CUSTOM_UNIT selects a zero-fee custom-unit Mint for the Payment Request flow.
const mintUrl = process.env.COCOD_TEST_MINT_URL;
const unit = process.env.CUSTOM_UNIT ?? 'sat';
const fee = process.env.CUSTOM_UNIT ? 0 : 1;
afterEach(cleanupWalletHarnesses);

function client(harness: WalletHarness) {
  return createV1Client({ url: harness.url, credentialFile: harness.clientCredentialFile });
}

async function fund(harness: WalletHarness, fundingMintUrl = harness.mint.url) {
  const wallet = client(harness);
  await wallet.registerMint({ mintUrl: fundingMintUrl, trusted: true });
  if (unit === 'sat') {
    expect(await requestBolt11Receive(wallet, { amount: '64', mintUrl: fundingMintUrl })).toMatch(
      /^ln/,
    );
  } else {
    const quote = await wallet.createMintQuote({
      method: 'bolt11',
      amount: '64',
      unit,
      mintUrl: fundingMintUrl,
    });
    await wallet.prepareMint({ mintUrl: quote.mintUrl, quoteId: quote.quoteId, amount: '64' });
  }
  // Background processors are disabled in this harness. Explicitly claim the paid quote via
  // Manager; issuance is setup, while Send/Receive and Payment Requests below use the CLI flows.
  const [pending] = await harness.manager.ops.mint.listPending();
  if (!pending) throw new Error('CLI did not prepare a Mint Operation');
  let operation = await harness.manager.ops.mint.execute(pending.id);
  for (let attempt = 0; operation.state !== 'finalized' && attempt < 30; attempt++) {
    await Bun.sleep(100);
    operation = await harness.manager.ops.mint.refresh(pending.id);
    if (operation.state === 'pending')
      operation = await harness.manager.ops.mint.execute(pending.id);
  }
  expect(operation.state).toBe('finalized');
  expect(await wallet.balances()).toMatchObject({ items: [{ unit, spendable: '64' }] });
  return wallet;
}

async function cli(harness: WalletHarness, args: string[], url = harness.url) {
  const process = Bun.spawn({
    cmd: ['bun', resolve(import.meta.dir, '../../src/index.ts'), '--url', url, ...args],
    env: { ...Bun.env, HOME: harness.home, COCOD_URL: undefined },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** Keep the real daemon and Wallet behind a transport that can lose or extend a response. */
function intercept(
  harness: WalletHarness,
  change: (path: string, response: Response) => Promise<Response>,
) {
  const commands: string[] = [];
  const proxy = startTcpTestServer({
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      commands.push(`${request.method} ${pathname}`);
      const response = await fetch(harness.url + pathname + search, {
        method: request.method,
        headers: request.headers,
        ...(request.method === 'POST' ? { body: await request.text() } : {}),
      });
      return change(pathname, response);
    },
  });
  addWalletCleanup(() => proxy.stop(true));
  return { url: proxy.url.origin, commands };
}

function assertSafe(document: unknown) {
  const json = JSON.stringify(document);
  for (const field of [
    'token',
    'proofs',
    'secret',
    'C',
    'outputData',
    'inputProofSecrets',
    'request',
  ]) {
    expect(json).not.toContain(`"${field}":`);
  }
}

describe.skipIf(!mintUrl)('CLI workflows over authenticated HTTP, real Mint and SQLite', () => {
  test.skipIf(unit !== 'sat')(
    'Send -> encoded token -> Receive and operation inspection',
    async () => {
      const sender = await startWalletHarness({ mintUrl });
      const receiver = await startWalletHarness({ mintUrl });
      const sending = await fund(sender);
      const receiving = client(receiver);
      await receiving.registerMint({ mintUrl: receiver.mint.url, trusted: true });
      const token = await sendCashu(sending, { amount: '16' });
      expect(token).toMatch(/^cashu/);
      expect(await receiveCashu(receiving, token)).toBe('Received 15 sat (fee: 1 sat)');
      expect(await receiving.balances()).toMatchObject({
        items: [{ unit: 'sat', spendable: '15' }],
      });
      expect(await sending.balances()).toMatchObject({ items: [{ unit: 'sat', spendable: '47' }] });
      const history = await sending.listHistory({ offset: 0, limit: 10 });
      const entry = history.items.find((item) => item.type === 'send');
      expect(entry?.operationId).toBeTruthy();
      const operation = await sending.getOperation('send', entry!.operationId!);
      expect(operation).toMatchObject({ state: 'pending', amount: '16', fee: '1' });
      assertSafe(operation);
      assertSafe(history);
      await sender.readOnlyCredential();
      assertSafe(await sending.getOperation('send', operation.id));
      await expect(sending.executeSend(operation.id)).rejects.toMatchObject({
        status: 403,
        code: 'forbidden',
      });
    },
    30_000,
  );

  test.skipIf(unit !== 'sat')(
    'a lost prepare response can be located and cancelled with the CLI',
    async () => {
      const sender = await startWalletHarness({ mintUrl });
      const wallet = await fund(sender);
      const proxy = intercept(sender, async (path, response) => {
        if (path !== '/v1/operations/send') return response;
        expect(response.status).toBe(201);
        await response.body?.cancel();
        return new Response('body lost', { status: 502 });
      });
      const sending = await cli(sender, ['send', 'cashu', '64'], proxy.url);
      expect(sending.code).toBe(1);
      expect(sending.stdout).toBe('');
      expect(sending.stderr).toContain('cocod operations prepared send');
      expect(proxy.commands.filter((entry) => entry.startsWith('POST'))).toEqual([
        'POST /v1/operations/send',
      ]);
      const listed = await cli(sender, ['operations', 'prepared', 'send', '--limit', '1']);
      expect(listed.code).toBe(0);
      const page = JSON.parse(listed.stdout);
      expect(page).toMatchObject({
        offset: 0,
        limit: 1,
        items: [{ state: 'prepared', amount: '64' }],
      });
      assertSafe(page);
      const cancelled = await cli(sender, ['operations', 'cancel', 'send', page.items[0].id]);
      expect(JSON.parse(cancelled.stdout)).toMatchObject({ state: 'rolled_back' });
      expect(await wallet.balances()).toMatchObject({
        items: [{ spendable: '64', reserved: '0' }],
      });
    },
    30_000,
  );

  test.skipIf(unit !== 'sat')(
    'additive fields and a lost execute body leave one privately recoverable Send',
    async () => {
      const sender = await startWalletHarness({ mintUrl });
      const wallet = await fund(sender);
      const proxy = intercept(sender, async (path, response) => {
        if (path.endsWith('/execute')) {
          expect(response.status).toBe(200);
          await response.body?.cancel();
          return new Response('upstream connection lost', { status: 502 });
        }
        const body = (await response.json()) as object;
        return Response.json({ ...body, futureField: true }, { status: response.status });
      });
      const sending = sendCashu(
        createV1Client({ url: proxy.url, credentialFile: sender.clientCredentialFile }),
        { amount: '16' },
      );
      await expect(sending).rejects.toBeInstanceOf(OperationCommandError);
      const [operation] = await sender.manager.ops.send.listInFlight();
      if (operation?.state !== 'pending') throw new Error('Expected the Send to await receipt');
      await expect(sending).rejects.toThrow(`cocod operations result send ${operation.id}`);
      expect(proxy.commands).toEqual([
        'POST /v1/operations/send',
        `POST /v1/operations/send/${operation.id}/execute`,
        `GET /v1/operations/send/${operation.id}`,
      ]);
      const show = await cli(sender, ['operations', 'show', 'send', operation.id]);
      expect(show.code).toBe(0);
      assertSafe(JSON.parse(show.stdout));
      const args = ['operations', 'result', 'send', operation.id];
      const result = await cli(sender, args);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual({
        token: sender.manager.wallet.encodeToken(operation.token!),
      });
      expect(await wallet.balances()).toMatchObject({ items: [{ spendable: '47' }] });
      await sender.readOnlyCredential();
      const denied = await cli(sender, args);
      expect(denied.code).toBe(1);
      expect(denied.stderr).toContain('forbidden');
      expect(denied.stdout).toBe('');
    },
    30_000,
  );

  test.skipIf(unit !== 'sat')(
    'typed execution errors retain the original cause and the observed state',
    async () => {
      const sender = await startWalletHarness({ mintUrl });
      await fund(sender);
      const proxy = intercept(sender, async (path, response) => {
        if (!path.endsWith('/execute')) return response;
        await response.body?.cancel();
        return Response.json(
          {
            error: {
              code: 'mint_unreachable',
              message: 'Uncertain result',
              retryable: false,
              details: { stage: 'execute' },
            },
          },
          { status: 502 },
        );
      });
      const sending = sendCashu(
        createV1Client({ url: proxy.url, credentialFile: sender.clientCredentialFile }),
        { amount: '16' },
      );
      await expect(sending).rejects.toMatchObject({
        code: 'mint_unreachable',
        status: 502,
        retryable: false,
        details: { stage: 'execute' },
        cause: expect.any(V1ClientError),
      });
      await expect(sending).rejects.toThrow('is pending');
      expect(proxy.commands.filter((entry) => entry.endsWith('/execute'))).toHaveLength(1);
    },
    30_000,
  );

  test.skipIf(unit !== 'sat')(
    'the CLI pays a BOLT11 invoice with one prepared Melt',
    async () => {
      const sender = await startWalletHarness({ mintUrl });
      await fund(sender);
      const result = await cli(sender, ['send', 'bolt11', createFakeInvoice(20)]);
      expect(result).toEqual({ code: 0, stdout: 'Invoice paid', stderr: '' });
      const history = await client(sender).listHistory({ offset: 0, limit: 10 });
      expect(history.items.filter((entry) => entry.type === 'melt')).toMatchObject([
        { state: 'finalized', amount: '20' },
      ]);
    },
    30_000,
  );

  test('Payment Request uses its unit, selects a payable Mint, and preserves receiver net value', async () => {
    const sender = await startWalletHarness();
    const receiver = await startWalletHarness({ mintUrl });
    const sending = await fund(sender, mintUrl!);
    await sending.registerMint({ mintUrl: sender.mint.url, trusted: true });
    const receiving = client(receiver);
    await receiving.registerMint({ mintUrl: receiver.mint.url, trusted: true });
    const amountless = new PaymentRequest({
      transport: [],
      id: 'choose-amount',
      unit,
      mints: [mintUrl!],
    }).toEncodedRequest();
    expect(await describePaymentRequest(sending, amountless)).toContain('an amount you choose');
    await expect(payPaymentRequest(sending, amountless)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(await sender.manager.ops.send.listInFlight()).toHaveLength(0);
    // Fixed receiver net value can use the existing 64-unit proof directly.
    const target = 64 - fee;
    const request = new PaymentRequest({
      transport: [],
      id: 'cli-payment',
      amount: target,
      unit,
      mints: [sender.mint.url, mintUrl!],
    }).toEncodedRequest();
    expect(await describePaymentRequest(sending, request)).toContain(`${target} ${unit}`);
    const output = await payPaymentRequest(sending, request);
    expect(output).toMatch(/^X-Cashu: cashu/);
    const token = output.slice('X-Cashu: '.length);
    const decoded = await sender.manager.wallet.decodeToken(token);
    expect(decoded.unit).toBe(unit);
    expect(decoded.proofs.reduce((sum, proof) => sum + proof.amount.toNumber(), 0)).toBe(64);
    await receiveCashu(receiving, token);
    expect(await receiving.balances()).toMatchObject({
      items: [{ unit, spendable: String(target) }],
    });
    const [send] = await sender.manager.ops.send.listInFlight();
    expect(send).toMatchObject({ mintUrl, needsSwap: false });
    assertSafe(await sending.getOperation('send', send!.id));
    expect(await sender.manager.ops.send.listInFlight()).toHaveLength(1);
  }, 30_000);
});
