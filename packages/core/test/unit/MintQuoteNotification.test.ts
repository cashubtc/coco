import { Amount } from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import { normalizeMintQuoteNotification } from '../../infra/MintQuoteNotification.ts';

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
