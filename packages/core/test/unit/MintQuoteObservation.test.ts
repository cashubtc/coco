import { Amount } from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import { resolveMintQuoteObservation } from '../../quotes/MintQuoteObservation';
import {
  mintQuoteFromBolt11Fixture,
  mintQuoteFromBolt12Fixture,
  mintQuoteFromOnchainFixture,
} from '../normalizedMintQuoteFixtures';

describe('resolveMintQuoteObservation', () => {
  const mintUrl = 'https://mint.test';
  const base = { unit: 'sat', expiry: Math.floor(Date.now() / 1000) + 3600, updated_at: 20 };

  function paidInvoice(issued = 0) {
    return mintQuoteFromBolt11Fixture(mintUrl, {
      ...base,
      quote: 'invoice',
      request: 'lnbc1test',
      amount: Amount.from(10),
      amount_paid: Amount.from(10),
      amount_issued: Amount.from(issued),
    });
  }

  function offer(amount: Amount | null) {
    return mintQuoteFromBolt12Fixture(mintUrl, {
      ...base,
      quote: 'offer',
      request: 'lno1test',
      amount,
      pubkey: '02'.padEnd(66, '1'),
      amount_paid: Amount.zero(),
      amount_issued: Amount.zero(),
    });
  }

  function onchainQuote() {
    return mintQuoteFromOnchainFixture(mintUrl, {
      ...base,
      quote: 'onchain',
      request: 'bc1qtest',
      pubkey: '02'.padEnd(66, '3'),
      amount_paid: Amount.from(10),
      amount_issued: Amount.from(2),
    });
  }

  it.each([
    [undefined, ''],
    ['', undefined],
  ])('ignores unlocked key representation changes from %j to %j', (local, remote) => {
    const existing = { ...paidInvoice(), pubkey: local };
    const incoming = { ...existing, pubkey: remote };
    expect(resolveMintQuoteObservation(existing, incoming)).toEqual({
      resolvedQuote: existing,
      disposition: 'ignored-unchanged',
    });
    expect(
      resolveMintQuoteObservation(existing, { ...incoming, remoteUpdatedAt: 21 }).disposition,
    ).toBe('accepted-freshness-only');
  });

  it('treats a compatibility-only BOLT11 state transition as freshness-only', () => {
    const existing = paidInvoice();
    const resolution = resolveMintQuoteObservation(existing, {
      ...existing,
      state: 'ISSUED',
      remoteUpdatedAt: 21,
    });

    expect(resolution.disposition).toBe('accepted-freshness-only');
    expect(resolution.resolvedQuote.state).toBe('PAID');
    expect(resolution.resolvedQuote.remoteUpdatedAt).toBe(21);
  });

  it.each([
    ['an older BOLT11 observation', paidInvoice(), 19, 10, 'ignored-stale'],
    ['conflicting BOLT11 counters', paidInvoice(), 20, 5, 'ignored-conflicting-accounting'],
    ['a BOLT11 issuance regression', paidInvoice(5), 21, 0, 'ignored-stale'],
    ['unchanged on-chain counters', onchainQuote(), 20, 2, 'ignored-unchanged'],
    ['conflicting on-chain counters', onchainQuote(), 20, 3, 'ignored-conflicting-accounting'],
    ['an older on-chain observation', onchainQuote(), 19, 3, 'ignored-stale'],
    ['an over-issued on-chain quote', onchainQuote(), 21, 11, 'ignored-invalid-background'],
  ] as const)('retains the stored quote for %s', (_, existing, time, issued, disposition) => {
    const resolution = resolveMintQuoteObservation(existing, {
      ...existing,
      remoteUpdatedAt: time,
      amountIssued: Amount.from(issued),
    });

    expect(resolution.disposition).toBe(disposition);
    expect(resolution.resolvedQuote).toBe(existing);
  });

  it('accepts monotonic accounting at a newer remote update', () => {
    const existing = paidInvoice();
    const resolution = resolveMintQuoteObservation(existing, {
      ...existing,
      amountIssued: Amount.from(10),
      remoteUpdatedAt: 21,
      state: 'UNPAID',
    });

    expect(resolution.disposition).toBe('accepted-meaningful-change');
    expect(resolution.resolvedQuote.state).toBe('ISSUED');
    expect(resolution.resolvedQuote.amountIssued.equals(Amount.from(10))).toBe(true);
  });

  it('classifies freshness-only changes for amountless BOLT12 quotes', () => {
    const existing = offer(null);
    const incoming = { ...existing, remoteUpdatedAt: 21 };
    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('accepted-freshness-only');
    expect(resolution.resolvedQuote).toBe(incoming);
  });

  it('classifies BOLT12 amount changes as meaningful', () => {
    const existing = offer(Amount.from(10));
    const amount = Amount.from(20);
    const incoming = {
      ...existing,
      amount,
      quoteData: { ...existing.quoteData, amount },
      remoteUpdatedAt: 21,
    };
    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('accepted-meaningful-change');
    expect(resolution.resolvedQuote).toBe(incoming);
  });

  it('keeps the last remote timestamp when unversioned on-chain accounting advances', () => {
    const existing = onchainQuote();
    const incoming = { ...existing, amountPaid: Amount.from(12), remoteUpdatedAt: null };
    const { resolvedQuote, disposition } = resolveMintQuoteObservation(existing, incoming);

    expect(disposition).toBe('accepted-meaningful-change');
    expect(resolvedQuote).toEqual({ ...incoming, remoteUpdatedAt: 20 });
    expect(resolveMintQuoteObservation(resolvedQuote, incoming)).toEqual({
      disposition: 'ignored-unchanged',
      resolvedQuote,
    });
  });
});
