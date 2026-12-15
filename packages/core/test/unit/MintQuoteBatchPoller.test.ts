import { Amount } from '@cashu/cashu-ts';
import { describe, expect, it, mock } from 'bun:test';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import {
  MintQuoteBatchPoller,
  type MintQuotePollingFailureCategory,
  type MintQuotePollingResult,
} from '../../infra/MintQuoteBatchPoller.ts';
import { MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import {
  HttpResponseError,
  MintFetchError,
  MintOperationError,
  MintQuoteValidationError,
  NetworkError,
} from '../../models/Error.ts';
import type { MintMethod } from '../../operations/mint/MintMethodHandler.ts';
import { cashuNormalizedBolt11Fixture } from '../normalizedMintQuoteFixtures.ts';

const mintUrl = 'https://mint.test';
const expiry = 1_721_234_567;

function bolt11(quote: string) {
  return cashuNormalizedBolt11Fixture({
    quote,
    request: `lnbc1${quote}`,
    amount: Amount.from(10),
    unit: 'sat',
    expiry,
    state: 'PAID',
  });
}

const reusable = {
  quote: 'a',
  request: 'lno1a',
  unit: 'sat',
  expiry,
  pubkey: '02'.padEnd(66, '2'),
  amount_paid: Amount.from(20),
  amount_issued: Amount.from(8),
};

function setup() {
  const batch = mock(async (): Promise<unknown> => []);
  const single = mock(async (_url: string, _method: MintMethod, id: string) => bolt11(id));
  const adapter = Object.assign(new MintAdapter(new MintRequestProvider()), {
    checkMintQuoteBatch: batch,
    checkMintQuote: single,
  });
  const capabilities = {
    supportsNut29MintQuoteCheck: mock(async () => true),
    getNut29MintQuoteCheckLimit: mock(async () => 100),
  };
  const poller = new MintQuoteBatchPoller(adapter, capabilities);
  return { poller, adapter, capabilities, batch, single };
}

function expectSelectionFailure(
  result: MintQuotePollingResult,
  ids: string[],
  category: MintQuotePollingFailureCategory,
  error?: Error,
) {
  expect(result.responseFailures).toEqual([]);
  expect(result.outcomes.map(({ quoteId }) => quoteId)).toEqual(ids);
  for (const outcome of result.outcomes) {
    if (outcome.status !== 'failed') throw new Error(`Expected ${outcome.quoteId} to fail`);
    expect(outcome.failure.category).toBe(category);
    if (error) expect(outcome.failure.error).toBe(error);
    else expect(outcome.failure.error).toBeInstanceOf(MintQuoteValidationError);
  }
}

describe('MintQuoteBatchPoller', () => {
  it('skips empty selections and rejects invalid selections before looking up capabilities', async () => {
    const { poller, capabilities, batch, single } = setup();
    expect(await poller.pollMintQuotes(mintUrl, 'bolt11', [])).toEqual({
      outcomes: [],
      responseFailures: [],
    });
    for (const ids of [
      ['a', 'a'],
      ['a', ''],
    ]) {
      expectSelectionFailure(
        await poller.pollMintQuotes(mintUrl, 'bolt11', ids),
        ids,
        'validation',
      );
    }
    const unsupported = await poller.pollMintQuotes(mintUrl, 'custom' as MintMethod, ['a']);
    expectSelectionFailure(unsupported, ['a'], 'validation');
    expect(capabilities.supportsNut29MintQuoteCheck).not.toHaveBeenCalled();
    expect(capabilities.getNut29MintQuoteCheckLimit).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
    expect(single).not.toHaveBeenCalled();
  });

  it.each(['unsupported', 'omitted'])(
    'uses only single checks with %s capabilities',
    async (mode) => {
      const { adapter, capabilities, single, batch } = setup();
      capabilities.supportsNut29MintQuoteCheck.mockResolvedValue(false);
      capabilities.getNut29MintQuoteCheckLimit.mockResolvedValue(1);
      const poller = new MintQuoteBatchPoller(
        adapter,
        mode === 'omitted' ? undefined : capabilities,
      );
      expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(1);

      const multi = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a', 'b']);
      expectSelectionFailure(multi, ['a', 'b'], 'incompatibility');
      expect(single).not.toHaveBeenCalled();

      const result = await poller.pollMintQuotes(`${mintUrl}/`, 'bolt11', ['a']);
      expect(result.outcomes).toEqual([{ status: 'updated', quoteId: 'a', snapshot: bolt11('a') }]);
      expect(single).toHaveBeenCalledWith(mintUrl, 'bolt11', 'a');
      expect(batch).not.toHaveBeenCalled();
    },
  );

  it('keeps batching available after an unsuccessful single check', async () => {
    const { poller, capabilities, single, batch } = setup();
    capabilities.supportsNut29MintQuoteCheck.mockResolvedValueOnce(false);
    const error = new HttpResponseError('missing quote', 404);
    single.mockRejectedValueOnce(error);
    const failed = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a']);
    expectSelectionFailure(failed, ['a'], 'incompatibility', error);

    batch.mockResolvedValueOnce([{ ...bolt11('a'), pubkey: null }]);
    const next = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a']);
    expect(batch).toHaveBeenCalledWith(mintUrl, 'bolt11', ['a']);
    expect(next.outcomes).toEqual([{ status: 'updated', quoteId: 'a', snapshot: bolt11('a') }]);
    expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(100);
  });

  it('matches reordered responses by ID and uses the normalized mint URL throughout', async () => {
    const { poller, capabilities, batch, single } = setup();
    const a = { ...bolt11('a'), updated_at: 123 };
    const b = bolt11('b');
    batch.mockResolvedValueOnce([b, a]);
    const result = await poller.pollMintQuotes(`${mintUrl}/`, 'bolt11', ['a', 'b']);
    expect(result).toEqual({
      outcomes: [
        { status: 'updated', quoteId: 'a', snapshot: a },
        { status: 'updated', quoteId: 'b', snapshot: b },
      ],
      responseFailures: [],
    });
    expect(await poller.getPollingLimit(`${mintUrl}/`, 'bolt11')).toBe(100);
    expect(capabilities.getNut29MintQuoteCheckLimit).toHaveBeenCalledWith(mintUrl, 'bolt11');
    expect(capabilities.supportsNut29MintQuoteCheck).toHaveBeenCalledWith(mintUrl, 'bolt11');
    expect(batch).toHaveBeenCalledWith(mintUrl, 'bolt11', ['a', 'b']);
    expect(single).not.toHaveBeenCalled();
  });

  it('reports extra and unidentified entries separately from missing selections', async () => {
    const { poller, batch } = setup();
    batch.mockResolvedValueOnce([null, bolt11('extra'), bolt11('a'), { quote: '' }, {}]);
    const result = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a', 'b']);
    expect(result.outcomes).toMatchObject([
      { status: 'updated', quoteId: 'a' },
      {
        status: 'failed',
        quoteId: 'b',
        failure: { category: 'malformed-response', responseQuoteId: 'b' },
      },
    ]);
    expect(result.responseFailures).toMatchObject([
      { category: 'malformed-response', responseIndex: 0 },
      { category: 'malformed-response', responseIndex: 1, responseQuoteId: 'extra' },
      { category: 'malformed-response', responseIndex: 3 },
      { category: 'malformed-response', responseIndex: 4 },
    ]);
    expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(1);
  });

  it('retains the first equivalent unlocked quote across unit and pubkey representations', async () => {
    const { poller, batch } = setup();
    const a = bolt11('a');
    batch.mockResolvedValueOnce([{ ...a, pubkey: null }, { ...a, unit: ' SAT ', pubkey: '' }, a]);
    const result = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a']);
    expect(result.outcomes).toEqual([{ status: 'updated', quoteId: 'a', snapshot: a }]);
    expect(result.responseFailures).toMatchObject([
      { category: 'malformed-response', responseQuoteId: 'a', responseIndex: 1 },
      { category: 'malformed-response', responseQuoteId: 'a', responseIndex: 2 },
    ]);
    expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(1);
  });

  it('keeps a valid duplicate and attributes additional invalid entries by response index', async () => {
    const { poller, batch } = setup();
    batch.mockResolvedValueOnce([{ quote: 'a' }, { quote: 'b' }, bolt11('a'), { quote: 'b' }]);
    const result = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a', 'b']);
    expect(result.outcomes).toMatchObject([
      { status: 'updated', quoteId: 'a', snapshot: bolt11('a') },
      { status: 'failed', quoteId: 'b', failure: { category: 'validation', responseQuoteId: 'b' } },
    ]);
    expect(result.responseFailures).toMatchObject([
      { category: 'validation', responseQuoteId: 'a', responseIndex: 0 },
      { category: 'validation', responseQuoteId: 'b', responseIndex: 3 },
    ]);
    expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(1);
  });

  it.each([
    { amount_paid: Amount.from(12) },
    { amount_issued: Amount.from(1) },
    { updated_at: 456 },
    { pubkey: reusable.pubkey },
    { state: 'UNPAID' },
  ])('rejects conflicting duplicates with %j', async (change) => {
    const { poller, batch } = setup();
    const first = { ...bolt11('a'), updated_at: 123 };
    batch.mockResolvedValueOnce([first, { ...first, ...change }]);
    const result = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a']);
    expectSelectionFailure(result, ['a'], 'malformed-response');
    expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(1);
  });

  it('distinguishes amountless BOLT12 duplicates from conflicting fixed offers', async () => {
    const { poller, batch } = setup();
    const b = { ...reusable, quote: 'b', amount: null };
    batch.mockResolvedValueOnce([
      reusable,
      { ...reusable, amount: null, updated_at: null },
      b,
      { ...b, amount: Amount.from(10) },
    ]);
    const result = await poller.pollMintQuotes(mintUrl, 'bolt12', ['a', 'b']);
    expect(result.outcomes).toMatchObject([
      { status: 'updated', quoteId: 'a', snapshot: { amount: null } },
      { status: 'failed', quoteId: 'b', failure: { category: 'malformed-response' } },
    ]);
    expect(result.responseFailures).toMatchObject([{ responseQuoteId: 'a', responseIndex: 1 }]);
  });

  it.each([
    ['unit', '   '],
    ['method', 'bolt12'],
    ['state', undefined],
    ['amount', Amount.zero()],
    ['amount_paid', undefined],
    ['amount_issued', 'invalid'],
    ['request', ''],
    ['expiry', 1.5],
    ['updated_at', 'yesterday'],
    ['pubkey', 42],
  ] as const)('isolates an invalid BOLT11 %s and downgrades', async (field, value) => {
    const { poller, batch } = setup();
    batch.mockResolvedValueOnce([{ ...bolt11('a'), [field]: value }, bolt11('b')]);
    const result = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a', 'b']);
    expect(result.outcomes).toMatchObject([
      { status: 'failed', quoteId: 'a', failure: { category: 'validation' } },
      { status: 'updated', quoteId: 'b' },
    ]);
    expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(1);
  });

  it.each([
    ['bolt12', 'fixed', { ...reusable, amount: Amount.from(12) }],
    ['bolt12', 'amountless', { ...reusable, amount: null }],
    ['onchain', 'over-issued', { ...reusable, request: 'bc1qa', amount_issued: Amount.from(21) }],
  ] as const)(
    'fills missing metadata and preserves accounting for a %s %s quote',
    async (method, _kind, snapshot) => {
      const { poller, batch } = setup();
      batch.mockResolvedValueOnce([snapshot]);
      const result = await poller.pollMintQuotes(mintUrl, method, ['a']);
      expect(result).toEqual({
        outcomes: [
          { status: 'updated', quoteId: 'a', snapshot: { ...snapshot, method, updated_at: null } },
        ],
        responseFailures: [],
      });
      expect(batch).toHaveBeenCalledWith(mintUrl, method, ['a']);
      expect(await poller.getPollingLimit(mintUrl, method)).toBe(100);
    },
  );

  it.each([
    ['bolt12', { amount: -1 }],
    ['bolt12', { amount_paid: undefined }],
    ['onchain', { amount_issued: undefined }],
    ['onchain', { pubkey: '' }],
  ] as const)('rejects structurally invalid %s quotes %j', async (method, change) => {
    const { poller, batch } = setup();
    batch.mockResolvedValueOnce([{ ...reusable, ...change }]);
    expectSelectionFailure(
      await poller.pollMintQuotes(mintUrl, method, ['a']),
      ['a'],
      'validation',
    );
    expect(await poller.getPollingLimit(mintUrl, method)).toBe(1);
  });

  it('rejects a non-array response for the whole selection', async () => {
    const { poller, batch } = setup();
    batch.mockResolvedValueOnce({ quotes: [] });
    const result = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a', 'b']);
    expectSelectionFailure(result, ['a', 'b'], 'malformed-response');
    expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(1);
  });

  for (const [category, error, limit] of [
    ['network', new NetworkError('offline'), 100],
    ['authentication', new HttpResponseError('unauthorized', 401), 100],
    ['authentication', new MintOperationError(30_001, 'blind auth required'), 100],
    ['rate-limit', new HttpResponseError('slow down', 429), 100],
    ['rate-limit', new MintOperationError(31_004, 'BAT mint rate limit exceeded'), 100],
    ['server', new HttpResponseError('unavailable', 503), 100],
    ['incompatibility', new HttpResponseError('not implemented', 405), 1],
    ['batch-size', new MintOperationError(11_017, 'batch too large'), 1],
    ['malformed-response', new HttpResponseError('bad response', 200), 1],
    ['validation', new MintOperationError(20_002, 'quote state conflict'), 1],
  ] as const) {
    it(`preserves ${category} errors (${error.message}) and uses limit ${limit} next turn`, async () => {
      const { poller, batch, single } = setup();
      batch.mockRejectedValueOnce(error).mockResolvedValueOnce([bolt11('a')]);
      const failed = await poller.pollMintQuotes(`${mintUrl}/`, 'bolt11', ['a', 'b']);
      expectSelectionFailure(failed, ['a', 'b'], category, error);
      expect(batch).toHaveBeenCalledTimes(1);
      expect(single).not.toHaveBeenCalled();
      expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(limit);

      const next = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a']);
      expect(next.outcomes[0]?.status).toBe('updated');
      expect(batch).toHaveBeenCalledTimes(limit === 1 ? 1 : 2);
      expect(single).toHaveBeenCalledTimes(limit === 1 ? 1 : 0);
    });

    it(`classifies wrapped mint-info failures (${error.message}) without downgrading`, async () => {
      const { poller, capabilities, batch, single } = setup();
      const wrapped = new MintFetchError(mintUrl, 'metadata unavailable', error);
      capabilities.supportsNut29MintQuoteCheck.mockRejectedValueOnce(wrapped);
      const result = await poller.pollMintQuotes(mintUrl, 'bolt11', ['a', 'b']);
      expectSelectionFailure(result, ['a', 'b'], category, wrapped);
      expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(100);
      expect(batch).not.toHaveBeenCalled();
      expect(single).not.toHaveBeenCalled();
    });
  }

  it('scopes downgrades to a session, mint and method and clears only the refreshed mint', async () => {
    const { poller, adapter, capabilities, batch } = setup();
    const other = 'https://other.test';
    batch.mockRejectedValue(new HttpResponseError('not implemented', 405));
    await poller.pollMintQuotes(mintUrl, 'bolt11', ['a']);
    expect(await poller.getPollingLimit(`${mintUrl}/`, 'bolt11')).toBe(1);
    expect(await poller.getPollingLimit(mintUrl, 'bolt12')).toBe(100);
    expect(await poller.getPollingLimit(other, 'bolt11')).toBe(100);
    const nextSession = new MintQuoteBatchPoller(adapter, capabilities);
    expect(await nextSession.getPollingLimit(mintUrl, 'bolt11')).toBe(100);

    await poller.pollMintQuotes(mintUrl, 'bolt12', ['a']);
    await poller.pollMintQuotes(other, 'bolt11', ['a']);
    poller.clearBatchUnavailable(`${mintUrl}/`);
    expect(await poller.getPollingLimit(mintUrl, 'bolt11')).toBe(100);
    expect(await poller.getPollingLimit(mintUrl, 'bolt12')).toBe(100);
    expect(await poller.getPollingLimit(other, 'bolt11')).toBe(1);
  });
});
