import { Amount } from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import { normalizeMintQuoteNotification } from '../../infra/MintQuoteNotification.ts';
import type { MintQuote } from '../../models/MintQuote.ts';
import { createBatchMintHarness } from '../fixtures/BatchMintHarness.ts';
import { ControlledSocket } from '../fixtures/ControlledSocket.ts';

const common = { quote: 'q', request: 'payment-request', unit: 'sat', expiry: null };
const amount = Amount.from(8);

describe('complete NUT-17 mint quote payloads', () => {
  it.each([
    ['UNPAID', 0, 0],
    ['PAID', 8, 0],
    ['ISSUED', 8, 8],
  ] as const)('projects a legacy BOLT11 %s quote into accounting', (state, paid, issued) => {
    expect(normalizeMintQuoteNotification('bolt11', { ...common, amount: 8, state })).toMatchObject(
      {
        ...common,
        method: 'bolt11',
        amount,
        state,
        updated_at: null,
        amount_paid: Amount.from(paid),
        amount_issued: Amount.from(issued),
      },
    );
  });

  it.each(['bolt12', 'onchain'] as const)(
    'accepts a legacy %s quote with both counters',
    (method) => {
      const payload = { ...common, pubkey: 'key', amount_paid: '10', amount_issued: 4 };
      expect(normalizeMintQuoteNotification(method, payload)).toMatchObject({
        ...common,
        method,
        updated_at: null,
        amount_paid: Amount.from(10),
        amount_issued: Amount.from(4),
      });
      expect(
        normalizeMintQuoteNotification(method, {
          ...payload,
          amount_issued: undefined,
          state: 'PAID',
        }),
      ).toBeUndefined();
      expect(
        normalizeMintQuoteNotification(method, { ...payload, pubkey: undefined }),
      ).toBeUndefined();
    },
  );

  it('preserves a fixed BOLT12 offer amount', () => {
    expect(
      normalizeMintQuoteNotification('bolt12', {
        ...common,
        pubkey: 'key',
        amount: '8',
        amount_paid: 16,
        amount_issued: 8,
      }),
    ).toMatchObject({ amount });
  });
});

it('publishes a watched payment once and silently stores the latest matching timestamp', async () => {
  const socket = new ControlledSocket();
  const h = await createBatchMintHarness({
    watchers: { mintOperationWatcher: {} },
    webSocketFactory: () => socket,
    subscriptions: { fastPollingIntervalMs: 60_000, slowPollingIntervalMs: 60_000 },
  });
  const updates: MintQuote[] = [];
  try {
    const polling = Promise.withResolvers<void>();
    h.mint.onQuoteChecked = polling.resolve;
    const quote = await h.coco.quotes.mint.create({
      mintUrl: h.mint.mintUrl,
      method: 'bolt11',
      amount,
    });
    await polling.promise;
    socket.emit('open');
    const subId = socket.requests[0]!.params.subId;
    h.coco.on('mint-quote:updated', ({ quote }) => {
      updates.push(quote);
    });
    const paid = { ...h.mint.quoteResponse(quote.quoteId), amount_paid: 8, updated_at: 20 };
    const notify = (payload: object) =>
      socket.emit('message', {
        data: JSON.stringify({ jsonrpc: '2.0', method: 'subscribe', params: { subId, payload } }),
      });

    notify(paid);
    notify(paid);
    notify({ ...paid, updated_at: 21 });
    notify({ ...paid, updated_at: 21, amount_issued: 8 });
    notify({ ...paid, updated_at: 22, request: 'different-invoice', amount_issued: 8 });
  } finally {
    // Drain every admitted notification, including the ones that publish no event.
    await h.dispose();
    h.uninstall();
  }

  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({ remoteUpdatedAt: 20, state: 'PAID' });
  expect(await h.repo.mintQuoteRepository.getMintQuoteById(updates[0]!)).toMatchObject({
    remoteUpdatedAt: 21,
    amountPaid: amount,
    amountIssued: Amount.zero(),
    state: 'PAID',
  });
});
