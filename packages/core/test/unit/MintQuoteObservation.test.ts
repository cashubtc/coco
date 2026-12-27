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
  const expiry = Math.floor(Date.now() / 1000) + 3600;

  describe('reusable accounting after local issuance', () => {
    const observed = mintQuoteFromOnchainFixture(mintUrl, {
      quote: 'deposit',
      request: 'bc1qtest',
      unit: 'sat',
      expiry,
      pubkey: '02'.padEnd(66, '1'),
      amount_paid: Amount.from(10),
      amount_issued: Amount.from(2),
      updated_at: 20,
    });
    const existing = { ...observed, updatedAt: 100, staleAccountingToken: 'mint:op2' };
    const matching = { observedStaleToken: 'mint:op2' };

    it.each([20, null])(
      'clears only the captured token on unchanged accounting at %j',
      (remoteUpdatedAt) => {
        const stale = { ...existing, remoteUpdatedAt };
        const incoming = { ...observed, remoteUpdatedAt, updatedAt: 120 };
        expect(resolveMintQuoteObservation(stale, incoming)).toEqual({
          disposition: 'ignored-unchanged',
          resolvedQuote: stale,
        });
        const result = resolveMintQuoteObservation(stale, incoming, matching);
        expect(result.disposition).toBe('accepted-freshness-only');
        expect(result.resolvedQuote).not.toHaveProperty('staleAccountingToken');
        expect(result.resolvedQuote).toEqual({ ...incoming, createdAt: stale.createdAt });
        expect(
          resolveMintQuoteObservation(stale, { ...incoming, updatedAt: 80 }, matching).resolvedQuote
            .updatedAt,
        ).toBe(100);
      },
    );

    it.each([
      ['older timestamp', { remoteUpdatedAt: 19 }, 'ignored-stale'],
      ['unversioned downgrade', { remoteUpdatedAt: null }, 'ignored-stale'],
      ['regression', { remoteUpdatedAt: 21, amountIssued: Amount.zero() }, 'ignored-stale'],
      ['conflicting counters', { amountIssued: Amount.from(3) }, 'ignored-conflicting-accounting'],
      ['invalid counters', { amountIssued: Amount.from(11) }, 'ignored-invalid-background'],
    ] as const)(
      'keeps the marker after rejected %s even with the captured token',
      (_, changes, disposition) => {
        const result = resolveMintQuoteObservation(existing, { ...observed, ...changes }, matching);
        expect(result.disposition).toBe(disposition);
        expect(result.resolvedQuote).toBe(existing);
        expect(result.resolvedQuote.staleAccountingToken).toBe('mint:op2');
      },
    );

    it.each([
      ['accepted-freshness-only', { remoteUpdatedAt: 21 }],
      [
        'accepted-meaningful-change',
        { remoteUpdatedAt: 21, amountPaid: Amount.from(12), amountIssued: Amount.from(4) },
      ],
    ] as const)('requires the current token to clear on %s', (disposition, changes) => {
      const incoming = { ...observed, ...changes };
      for (const observedStaleToken of [undefined, 'mint:op1']) {
        expect(resolveMintQuoteObservation(existing, incoming, { observedStaleToken })).toEqual({
          disposition,
          resolvedQuote: { ...incoming, staleAccountingToken: 'mint:op2' },
        });
      }
      const result = resolveMintQuoteObservation(existing, incoming, matching);
      expect(result.disposition).toBe(disposition);
      expect(result.resolvedQuote).toEqual(incoming);
      expect(result.resolvedQuote).not.toHaveProperty('staleAccountingToken');
    });
  });

  it.each([
    [undefined, ''],
    ['', undefined],
  ])('ignores unlocked key representation changes from %j to %j', (local, remote) => {
    const existing = mintQuoteFromBolt11Fixture(mintUrl, {
      quote: 'unlocked-quote',
      request: 'lnbc1test',
      amount: Amount.from(10),
      unit: 'sat',
      expiry,
      state: 'PAID',
      pubkey: local,
      updated_at: 20,
    });

    expect(resolveMintQuoteObservation(existing, { ...existing, pubkey: remote })).toEqual({
      resolvedQuote: existing,
      disposition: 'ignored-unchanged',
    });
    expect(
      resolveMintQuoteObservation(existing, {
        ...existing,
        pubkey: remote,
        remoteUpdatedAt: 21,
      }).disposition,
    ).toBe('accepted-freshness-only');
  });

  it('treats a compatibility-only BOLT11 state transition as freshness-only', () => {
    const existing = mintQuoteFromBolt11Fixture(mintUrl, {
      quote: 'bolt11-state-change',
      request: 'lnbc1test',
      amount: Amount.from(10),
      unit: 'sat',
      expiry,
      state: 'PAID',
      updated_at: 20,
    });
    const incoming = {
      ...existing,
      state: 'ISSUED' as const,
      remoteUpdatedAt: 21,
    };

    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('accepted-freshness-only');
    expect(resolution.resolvedQuote.state).toBe('PAID');
    expect(resolution.resolvedQuote.remoteUpdatedAt).toBe(21);
  });

  it('ignores BOLT11 observations older than the stored remote update', () => {
    const existing = mintQuoteFromBolt11Fixture(mintUrl, {
      quote: 'bolt11-stale',
      request: 'lnbc1test',
      amount: Amount.from(10),
      unit: 'sat',
      expiry,
      amount_paid: Amount.from(10),
      amount_issued: Amount.zero(),
      updated_at: 20,
    });
    const incoming = {
      ...existing,
      amountIssued: Amount.from(10),
      remoteUpdatedAt: 19,
    };

    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('ignored-stale');
    expect(resolution.resolvedQuote).toBe(existing);
  });

  it('ignores conflicting accounting at the same remote update', () => {
    const existing = mintQuoteFromBolt11Fixture(mintUrl, {
      quote: 'bolt11-conflict',
      request: 'lnbc1test',
      amount: Amount.from(10),
      unit: 'sat',
      expiry,
      amount_paid: Amount.from(10),
      amount_issued: Amount.zero(),
      updated_at: 20,
    });
    const incoming = {
      ...existing,
      amountIssued: Amount.from(5),
    };

    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('ignored-conflicting-accounting');
    expect(resolution.resolvedQuote).toBe(existing);
  });

  it('ignores accounting component regressions even with a newer update', () => {
    const existing = mintQuoteFromBolt11Fixture(mintUrl, {
      quote: 'bolt11-regression',
      request: 'lnbc1test',
      amount: Amount.from(10),
      unit: 'sat',
      expiry,
      amount_paid: Amount.from(10),
      amount_issued: Amount.from(5),
      updated_at: 20,
    });
    const incoming = {
      ...existing,
      amountIssued: Amount.zero(),
      remoteUpdatedAt: 21,
    };

    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('ignored-stale');
    expect(resolution.resolvedQuote).toBe(existing);
  });

  it('accepts monotonic accounting at a newer remote update', () => {
    const existing = mintQuoteFromBolt11Fixture(mintUrl, {
      quote: 'bolt11-forward',
      request: 'lnbc1test',
      amount: Amount.from(10),
      unit: 'sat',
      expiry,
      amount_paid: Amount.from(10),
      amount_issued: Amount.zero(),
      updated_at: 20,
    });
    const incoming = {
      ...existing,
      amountIssued: Amount.from(10),
      remoteUpdatedAt: 21,
      state: 'UNPAID' as const,
    };

    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('accepted-meaningful-change');
    expect(resolution.resolvedQuote.state).toBe('ISSUED');
    expect(resolution.resolvedQuote.amountIssued.equals(Amount.from(10))).toBe(true);
  });

  it('classifies freshness-only changes for amountless BOLT12 quotes', () => {
    const existing = mintQuoteFromBolt12Fixture(mintUrl, {
      quote: 'bolt12-freshness',
      request: 'lno1test',
      method: 'bolt12',
      amount: null,
      unit: 'sat',
      expiry,
      pubkey: '02'.padEnd(66, '1'),
      amount_paid: Amount.zero(),
      amount_issued: Amount.zero(),
      updated_at: 20,
    });
    const incoming = { ...existing, remoteUpdatedAt: 21 };

    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('accepted-freshness-only');
    expect(resolution.resolvedQuote).toBe(incoming);
  });

  it('classifies BOLT12 amount changes as meaningful', () => {
    const existing = mintQuoteFromBolt12Fixture(mintUrl, {
      quote: 'bolt12-amount-change',
      request: 'lno1test',
      method: 'bolt12',
      amount: Amount.from(10),
      unit: 'sat',
      expiry,
      pubkey: '02'.padEnd(66, '2'),
      amount_paid: Amount.zero(),
      amount_issued: Amount.zero(),
      updated_at: 20,
    });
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

  it('ignores an unchanged observation at the same freshness timestamp', () => {
    const existing = mintQuoteFromOnchainFixture(mintUrl, {
      quote: 'onchain-unchanged',
      request: 'bc1qtest',
      method: 'onchain',
      unit: 'sat',
      expiry,
      pubkey: '02'.padEnd(66, '3'),
      amount_paid: Amount.from(10),
      amount_issued: Amount.from(2),
      updated_at: 20,
    });
    const incoming = { ...existing };

    const resolution = resolveMintQuoteObservation(existing, incoming);

    expect(resolution.disposition).toBe('ignored-unchanged');
    expect(resolution.resolvedQuote).toBe(existing);
  });
});
