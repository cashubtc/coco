import { Amount, OutputData, type Proof } from '@cashu/cashu-ts';
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { v3Id, v3Proofs, v3Seed } from '../../../adapter-tests/src/fixtures/v3.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import {
  testLegacyMintKeysetId,
  testMintKeypairs,
  testMintKeysetId,
} from '../fixtures/MintMetadata.ts';
import type { MintRequestFn, MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';

const mintUrl = 'https://mint.test';
const expiry = Math.floor(Date.now() / 1000) + 3600;
const mintInfo = {
  name: 'test mint',
  pubkey: 'pubkey',
  version: '1.0.0',
  contact: [],
  nuts: {
    '4': { methods: [], disabled: false },
    '5': { methods: [], disabled: false },
  },
};
const keysetEntry = { id: testMintKeysetId(), unit: 'sat', active: true };
const keysets = { keysets: [keysetEntry] };
const onchainMintQuote = {
  quote: 'mint-quote',
  request: 'bc1ptest',
  method: 'onchain',
  unit: 'sat',
  expiry,
  pubkey: 'quote-pubkey',
  amount_paid: Amount.from(10),
  amount_issued: Amount.zero(),
  updated_at: null,
};
const bolt11MeltQuote = {
  quote: 'melt-11',
  request: 'lnbc1melt',
  method: 'bolt11',
  amount: Amount.from(10),
  unit: 'sat',
  expiry,
  fee_reserve: Amount.from(1),
  state: 'PAID' as const,
  payment_preimage: 'preimage',
};
const bolt12MeltQuote = {
  quote: 'melt-12',
  request: 'lno1offer',
  method: 'bolt12',
  amount: Amount.from(10),
  unit: 'sat',
  expiry,
  fee_reserve: Amount.from(1),
  state: 'PENDING' as const,
  payment_preimage: null,
};
const onchainMeltQuote = {
  quote: 'melt-onchain',
  request: 'bc1ptest',
  method: 'onchain',
  amount: Amount.from(10),
  unit: 'sat',
  expiry,
  fee_options: [{ fee_index: 7, fee_reserve: Amount.from(2), estimated_blocks: 6 }],
  selected_fee_index: null,
  state: 'UNPAID' as const,
  outpoint: null,
};

type FakeCashuMint = {
  getInfo: ReturnType<typeof mock>;
  getLazyMintInfo: ReturnType<typeof mock>;
  getKeySets: ReturnType<typeof mock>;
  getKeys: ReturnType<typeof mock>;
  checkMintQuote: ReturnType<typeof mock>;
  checkMintQuoteBatch: ReturnType<typeof mock>;
  checkMeltQuoteBolt11: ReturnType<typeof mock>;
  checkMeltQuoteBolt12: ReturnType<typeof mock>;
  checkMeltQuoteOnchain: ReturnType<typeof mock>;
  check: ReturnType<typeof mock>;
  meltBolt11: ReturnType<typeof mock>;
  meltBolt12: ReturnType<typeof mock>;
  meltOnchain: ReturnType<typeof mock>;
};

function installFakeMint(adapter: MintAdapter, fakeMint: FakeCashuMint): void {
  (adapter as unknown as { cashuMints: Record<string, FakeCashuMint> }).cashuMints[mintUrl] =
    fakeMint;
}

describe('MintAdapter', () => {
  let adapter: MintAdapter;
  let requestProvider: MintRequestProvider;
  let fakeMint: FakeCashuMint;

  beforeEach(() => {
    requestProvider = {
      getRequestFn: mock(() => async () => new Response('{}')),
    } as unknown as MintRequestProvider;
    adapter = new MintAdapter(requestProvider);
    fakeMint = {
      getInfo: mock(async () => mintInfo),
      getLazyMintInfo: mock(async () => ({
        requiresBlindAuthToken: mock(() => false),
        requiresClearAuthToken: mock(() => false),
      })),
      getKeySets: mock(async () => keysets),
      getKeys: mock(async () => ({
        keysets: [{ id: keysetEntry.id, unit: 'sat', keys: testMintKeypairs }],
      })),
      checkMintQuote: mock(async () => onchainMintQuote),
      checkMintQuoteBatch: mock(async () => [
        {
          quote: 'quote-1',
          request: 'lnbc1quote-1',
          method: 'bolt11',
          amount: Amount.from(10),
          amount_paid: Amount.from(10),
          amount_issued: Amount.zero(),
          updated_at: null,
          unit: 'sat',
          expiry,
          state: 'PAID',
        },
      ]),
      checkMeltQuoteBolt11: mock(async () => bolt11MeltQuote),
      checkMeltQuoteBolt12: mock(async () => bolt12MeltQuote),
      checkMeltQuoteOnchain: mock(async () => onchainMeltQuote),
      check: mock(async () => ({ states: [{ Y: 'Y1', state: 'UNSPENT', witness: null }] })),
      meltBolt11: mock(async () => bolt11MeltQuote),
      meltBolt12: mock(async () => bolt12MeltQuote),
      meltOnchain: mock(async () => ({ ...onchainMeltQuote, state: 'PENDING' as const })),
    };
    installFakeMint(adapter, fakeMint);
  });

  it('manages mint auth providers and invalidates cached mint instances', () => {
    const provider = {
      getBlindAuthToken: mock(async () => 'blind-auth-token'),
      getCAT: mock(() => undefined),
      setCAT: mock(() => undefined),
    };

    adapter.setAuthProvider(mintUrl, provider);
    expect(adapter.getAuthProvider(mintUrl)).toBe(provider);
    expect(
      (adapter as unknown as { cashuMints: Record<string, FakeCashuMint> }).cashuMints[mintUrl],
    ).toBeUndefined();

    installFakeMint(adapter, fakeMint);
    adapter.clearAuthProvider(mintUrl);

    expect(adapter.getAuthProvider(mintUrl)).toBeUndefined();
    expect(
      (adapter as unknown as { cashuMints: Record<string, FakeCashuMint> }).cashuMints[mintUrl],
    ).toBeUndefined();
  });

  it('delegates mint metadata and quote checks to the cached Cashu mint', async () => {
    await expect(adapter.fetchMintInfo(mintUrl)).resolves.toEqual(mintInfo);
    await expect(adapter.fetchKeysets(mintUrl)).resolves.toEqual(keysets);
    await expect(adapter.fetchKeysForId(mintUrl, keysetEntry)).resolves.toEqual(testMintKeypairs);
    await expect(adapter.checkMintQuote(mintUrl, 'onchain', 'mint-quote')).resolves.toEqual(
      onchainMintQuote,
    );

    expect(fakeMint.getKeys).toHaveBeenCalledWith(keysetEntry.id);
    expect(fakeMint.checkMintQuote).toHaveBeenCalledWith('onchain', 'mint-quote');
  });

  it('delegates NUT-29 quote normalization to the cached Cashu mint', async () => {
    await expect(
      adapter.checkMintQuoteBatch(mintUrl, 'bolt11', ['quote-1']),
    ).resolves.toMatchObject([
      {
        quote: 'quote-1',
        method: 'bolt11',
        amount_paid: Amount.from(10),
        amount_issued: Amount.zero(),
        updated_at: null,
      },
    ]);

    expect(fakeMint.checkMintQuoteBatch).toHaveBeenCalledWith('bolt11', ['quote-1']);
  });

  it('rejects key lookups that return anything other than one keyset', async () => {
    fakeMint.getKeys = mock(async () => ({ keysets: [] }));

    await expect(adapter.fetchKeysForId(mintUrl, keysetEntry)).rejects.toThrow('Expected 1 keyset');
  });

  it('rejects keys that do not derive the advertised keyset id', async () => {
    fakeMint.getKeys = mock(async () => ({
      keysets: [
        {
          id: keysetEntry.id,
          unit: 'sat',
          keys: { ...testMintKeypairs, '1': `02${'a'.repeat(64)}` },
        },
      ],
    }));

    await expect(adapter.fetchKeysForId(mintUrl, keysetEntry)).rejects.toThrow('do not derive');
  });

  it('accepts legacy `00`-prefixed keyset ids, which derive from the keys alone', async () => {
    const legacy = { id: testLegacyMintKeysetId(), unit: 'sat', active: true };
    fakeMint.getKeys = mock(async () => ({
      keysets: [{ id: legacy.id, unit: 'sat', keys: testMintKeypairs }],
    }));

    await expect(adapter.fetchKeysForId(mintUrl, legacy)).resolves.toEqual(testMintKeypairs);
  });

  it('accepts a keyset whose id commits to a final expiry `/v1/keys` omits', async () => {
    const final_expiry = 2059210353;
    const expiring = {
      id: testMintKeysetId('sat', { expiry: final_expiry }),
      unit: 'sat',
      active: true,
    };
    fakeMint.getKeys = mock(async () => ({
      keysets: [{ id: expiring.id, unit: 'sat', keys: testMintKeypairs }],
    }));

    await expect(adapter.fetchKeysForId(mintUrl, { ...expiring, final_expiry })).resolves.toEqual(
      testMintKeypairs,
    );
  });

  it('rejects a keys response that contradicts the advertised entry', async () => {
    fakeMint.getKeys = mock(async () => ({
      keysets: [{ id: keysetEntry.id, unit: 'usd', keys: testMintKeypairs }],
    }));

    await expect(adapter.fetchKeysForId(mintUrl, keysetEntry)).rejects.toThrow('contradict');
  });

  it('skips an unverifiable keyset instead of failing the whole metadata refresh', async () => {
    const bad = { id: `01${'a'.repeat(64)}`, unit: 'sat', active: false };
    fakeMint.getKeySets = mock(async () => ({ keysets: [keysetEntry, bad] }));
    fakeMint.getKeys = mock(async (id: string) => ({
      keysets: [{ id, unit: 'sat', keys: testMintKeypairs }],
    }));

    const metadata = await adapter.fetchMintMetadata(mintUrl, []);

    expect(metadata.keysets).toHaveLength(1);
    expect(metadata.keysets[0]?.id).toBe(keysetEntry.id);
  });

  it('refetches stored keys once the advertised entry no longer derives them', async () => {
    const known = { mintUrl, ...keysetEntry, feePpk: 0, updatedAt: 0, keypairs: testMintKeypairs };
    // An `01` id commits to the fee, so this entry cannot be the keyset the stored keys belong to.
    fakeMint.getKeySets = mock(async () => ({
      keysets: [{ ...keysetEntry, input_fee_ppk: 100 }],
    }));

    const metadata = await adapter.fetchMintMetadata(mintUrl, [known]);

    expect(fakeMint.getKeys).toHaveBeenCalledWith(keysetEntry.id);
    expect(metadata.keysets).toHaveLength(0);
  });

  it('reuses stored keys that still derive the advertised entry', async () => {
    const known = { mintUrl, ...keysetEntry, feePpk: 0, updatedAt: 0, keypairs: testMintKeypairs };

    const metadata = await adapter.fetchMintMetadata(mintUrl, [known]);

    expect(fakeMint.getKeys).not.toHaveBeenCalled();
    expect(metadata.keysets[0]?.keypairs).toEqual(testMintKeypairs);
  });

  it('derives the advertised id from the keyset entry, not the keys response', async () => {
    // The mint charges a fee the /v1/keys response omits; the advertised entry is authoritative.
    await expect(
      adapter.fetchKeysForId(mintUrl, { ...keysetEntry, input_fee_ppk: 2 }),
    ).rejects.toThrow('do not derive');
  });

  it('delegates melt quote checks and state-only helpers', async () => {
    await expect(adapter.checkMeltQuote(mintUrl, 'melt-11')).resolves.toEqual(bolt11MeltQuote);
    await expect(adapter.checkMeltQuoteBolt12(mintUrl, 'melt-12')).resolves.toEqual(
      bolt12MeltQuote,
    );
    await expect(adapter.checkMeltQuoteOnchain(mintUrl, 'melt-onchain')).resolves.toEqual(
      onchainMeltQuote,
    );
    await expect(adapter.checkMeltQuoteState(mintUrl, 'melt-11')).resolves.toBe('PAID');
    await expect(adapter.checkMeltQuoteBolt12State(mintUrl, 'melt-12')).resolves.toBe('PENDING');
    await expect(adapter.checkMeltQuoteOnchainState(mintUrl, 'melt-onchain')).resolves.toBe(
      'UNPAID',
    );

    expect(fakeMint.checkMeltQuoteBolt11).toHaveBeenCalledWith('melt-11');
    expect(fakeMint.checkMeltQuoteBolt12).toHaveBeenCalledWith('melt-12');
    expect(fakeMint.checkMeltQuoteOnchain).toHaveBeenCalledWith('melt-onchain');
  });

  it('delegates proof state checks and custom melt calls with blinded change outputs', async () => {
    const { bearer } = v3Proofs();
    const { amount, id, secret, C } = bearer;
    const witness = JSON.stringify({ signatures: ['signature'] });
    const proof = { ...bearer, witness };
    const wireProof = { amount, id, secret, C, witness };
    const output = OutputData.createSingleDeterministicData(0, v3Seed, 1, v3Id);

    await expect(adapter.checkProofStates(mintUrl, ['Y1'])).resolves.toEqual([
      { Y: 'Y1', state: 'UNSPENT', witness: null },
    ]);
    await expect(adapter.customMeltBolt11(mintUrl, [proof], [output], 'melt-11')).resolves.toEqual(
      bolt11MeltQuote,
    );
    await expect(adapter.customMeltBolt12(mintUrl, [proof], [output], 'melt-12')).resolves.toEqual(
      bolt12MeltQuote,
    );
    await expect(
      adapter.customMeltOnchain(mintUrl, [proof], [output], 'melt-onchain', 7),
    ).resolves.toEqual({ ...onchainMeltQuote, state: 'PENDING' });

    expect(fakeMint.check).toHaveBeenCalledWith({ Ys: ['Y1'] });
    expect(fakeMint.meltBolt11).toHaveBeenCalledWith({
      quote: 'melt-11',
      inputs: [wireProof],
      outputs: [output.blindedMessage],
    });
    expect(fakeMint.meltBolt12).toHaveBeenCalledWith({
      quote: 'melt-12',
      inputs: [wireProof],
      outputs: [output.blindedMessage],
    });
    expect(fakeMint.meltOnchain).toHaveBeenCalledWith({
      quote: 'melt-onchain',
      inputs: [wireProof],
      outputs: [output.blindedMessage],
      fee_index: 7,
      prefer_async: true,
    });
    expect(proof.spend_info).toEqual(bearer.spend_info);
  });

  it('keeps spending data out of all three serialized Melt requests', async () => {
    const requests: Record<string, unknown>[] = [];
    const request: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
      const body = parseRequestBody(options.requestBody)!;
      requests.push(body);
      return { quote: body.quote, amount: 7, unit: 'sat', expiry, state: 'PENDING' } as T;
    };
    requestProvider.getRequestFn = () => request;
    const wire = new MintAdapter(requestProvider);
    const { bearer } = v3Proofs();
    const proof = {
      ...bearer,
      spendInfo: bearer.spend_info,
      witness: '{"signatures":["signature"]}',
    };
    const output = OutputData.createSingleDeterministicData(0, v3Seed, 1, v3Id);
    await wire.customMeltBolt11(mintUrl, [proof], [output], 'bolt11');
    await wire.customMeltBolt12(mintUrl, [proof], [output], 'bolt12');
    await wire.customMeltOnchain(mintUrl, [proof], [output], 'onchain', 0);
    expect(requests.map((body) => body.quote)).toEqual(['bolt11', 'bolt12', 'onchain']);
    for (const body of requests) {
      expect((body.inputs as Proof[])[0]?.witness).toBe(proof.witness);
      expect(JSON.stringify(body)).not.toMatch(/spend_info|spendInfo/);
      expect(JSON.stringify(body)).not.toContain(bearer.spend_info.k);
      expect(JSON.stringify(body)).not.toContain(output.spendInfo!.k!);
    }
  });

  it('normalizes wire mint info responses that omit optional method fields', async () => {
    const wire = {
      ...mintInfo,
      nuts: {
        '4': { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false },
        '5': { methods: [{ method: 'bolt11', unit: 'sat', min_amount: 1 }], disabled: false },
      },
    };
    const requests: string[] = [];
    const wireAdapter = new MintAdapter({
      getRequestFn:
        () =>
        async ({ endpoint }: { endpoint: string }) => {
          requests.push(endpoint);
          return structuredClone(wire);
        },
    } as unknown as MintRequestProvider);

    const info = await wireAdapter.fetchMintInfo(mintUrl);

    expect(requests).toEqual([`${mintUrl}/v1/info`]);
    expect(info.nuts['4'].methods).toEqual([
      { method: 'bolt11', unit: 'sat', method_name: 'Bolt11', min_amount: null, max_amount: null },
    ]);
    expect(info.nuts['5'].methods).toEqual([
      { method: 'bolt11', unit: 'sat', method_name: 'Bolt11', min_amount: 1, max_amount: null },
    ]);
  });
});
