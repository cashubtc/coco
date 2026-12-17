import {
  Amount,
  AuthManager,
  CashuNip07,
  Mint,
  OutputData,
  ScriptPath,
  Wallet,
  bytesToHex,
  deriveKeysetId,
  deriveLeafKey,
  deriveNumsOffset,
  deriveSecretAndBlindingFactor,
  getDecodedToken,
  getEncodedToken,
  getPubKeyFromPrivKey,
  hashToCurveHex,
  hexToBytes,
  mnemonicToSeedSync,
  verifyReceivedProofs,
  type Proof,
  type RequestFn,
  type RequestOptions,
  type SwapPreview,
} from '@cashu/cashu-ts';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'bun:test';
import { KeypairDerivation } from '../../keypairs/KeypairDerivation.ts';
import {
  batchQuotes,
  blindAuth,
  blindedMessages,
  derivations,
  feeOptions,
  key16,
  keysetIds,
  leafKeys,
  meltDigests,
  mixedSwap,
  partialMintDigest,
  quoteMnemonic,
  quotePubkeys,
  refund,
  satKeys,
  seedHex,
  swapDigest,
  tokens,
} from '../fixtures/CashuV3Vectors.ts';
import { testMintInfo } from '../fixtures/MintMetadata.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';

// Exercise cashu-ts directly. Coco's Wallet Instances still exclude 02 keysets.
const mintUrl = 'https://mint.test';
const id = keysetIds.sat;
const authKeys = { '1': satKeys['1'] };
const seed = hexToBytes(seedHex);
const zero = Amount.from(0);
const refundKey = '4'.padStart(64, '0');

function wallet(leaves?: string[], customRequest?: RequestFn) {
  const instance = new Wallet(new Mint(mintUrl, { customRequest }));
  instance.loadMintFromCache(
    {
      ...testMintInfo,
      nuts: {
        ...testMintInfo.nuts,
        '10': { supported: true, leaves },
        '29': { methods: ['bolt11'], max_batch_size: 2 },
      },
    },
    { mintUrl, keysets: [{ id, unit: 'sat', active: true, keys: satKeys }] },
  );
  return instance;
}

function proof(kind: 'bearer' | 'refund'): Proof {
  const index = kind === 'bearer' ? 0 : 3;
  return getDecodedToken(tokens[index]!.token, [id]).proofs[0]!;
}

// Only the published blinded messages are signed. The SDK also needs distinct local
// secrets for its preview, but these tests never unblind the outputs.
function outputs(...amounts: number[]) {
  return amounts.map(
    (amount, i) =>
      new OutputData(
        { id, amount: Amount.from(amount), B_: blindedMessages[i]! },
        1n,
        hexToBytes(derivations[i]!.secret),
      ),
  );
}

function swap(inputs: Proof[], ...amounts: number[]): SwapPreview {
  return { inputs, amount: zero, fees: zero, sendTotal: zero, keepOutputs: outputs(...amounts) };
}

// BIP-340 signing uses fresh randomness. Check each signature against the expected
// digest directly with Noble so the SDK does not choose the digest for verification.
function verifies(signature: string, digest: string, pubkey: string) {
  return schnorr.verify(hexToBytes(signature), hexToBytes(digest), hexToBytes(pubkey.slice(2)));
}

function witnessOf(input: Pick<Proof, 'witness'>) {
  if (typeof input.witness !== 'string') throw new Error('Expected a serialized witness');
  const witness: { signatures: string[]; leaf?: string } = JSON.parse(input.witness);
  expect(witness.signatures).toHaveLength(1);
  return witness;
}

describe('Cashu v3 keysets and derivation', () => {
  it('derives all four NUT-02 IDs, excluding expiry from the commitment', () => {
    const sat = { versionByte: 2, unit: 'sat' };
    expect(deriveKeysetId(satKeys, sat)).toBe(id);
    expect(deriveKeysetId(satKeys, { ...sat, input_fee_ppk: 100, expiry: 2000000000 })).toBe(
      keysetIds.fee,
    );
    expect(deriveKeysetId({ ...satKeys, '16': key16 }, sat)).toBe(keysetIds.extended);
    expect(deriveKeysetId(authKeys, { versionByte: 2, unit: 'auth' })).toBe(keysetIds.auth);
  });

  for (const vector of derivations) {
    it(`derives NUT-13 counter ${vector.counter}`, () => {
      const derived = deriveSecretAndBlindingFactor(seed, id, vector.counter);
      expect(bytesToHex(derived.secretKey!)).toBe(vector.secret_key);
      expect(bytesToHex(derived.secret)).toBe(vector.secret);
      expect(bytesToHex(derived.blindingFactor)).toBe(vector.blinding_factor);
      expect(bytesToHex(deriveNumsOffset(seed, id, vector.counter))).toBe(vector.nums_offset);
      if (vector.Y) expect(hashToCurveHex(vector.secret, id)).toBe(vector.Y);
    });
  }

  it('derives the NUT-13 leaf keys at counter zero', () => {
    for (const vector of leafKeys) {
      const key = deriveLeafKey(seed, id, vector.counter, vector.index);
      expect(bytesToHex(key)).toBe(vector.privkey);
      expect(bytesToHex(getPubKeyFromPrivKey(key))).toBe(vector.pubkey);
    }
  });

  it('derives the five NUT-20 quote public keys through Coco', async () => {
    const source = new KeypairDerivation(async () => mnemonicToSeedSync(quoteMnemonic));
    const { derive } = await source.prepare('nut20_mint_quote');
    expect(quotePubkeys.map((_, i) => derive(i).publicKeyHex)).toEqual(quotePubkeys);
  });
});

describe('NUT-00 tokens and Swap', () => {
  for (const { token, ...fields } of tokens) {
    it(`round-trips V4 spend info with ${Object.keys(fields.spend_info).join(', ')}`, () => {
      const decoded = getDecodedToken(token, [id]);
      expect(decoded.mint).toBe(mintUrl);
      expect(decoded.unit).toBe('sat');
      expect(decoded.proofs).toEqual([{ ...fields, id, amount: Amount.from(8) }]);
      expect(getEncodedToken(decoded)).toBe(token);
    });
  }

  it('verifies the bearer pairing and signs the key-path Swap', async () => {
    const bearer = proof('bearer');
    const result = await verifyReceivedProofs([bearer], () => ({ id, keys: satKeys }));
    expect(result).toEqual({ valid: [bearer], invalid: [] });
    const signed = await wallet().signSwapPreview(swap([bearer], 4, 4));
    expect(verifies(witnessOf(signed.inputs[0]!).signatures[0]!, swapDigest, bearer.secret)).toBe(
      true,
    );
  });

  it('signs the mixed Swap in SDK wire order and leaves the legacy input unsigned', async () => {
    const bearer = proof('bearer');
    const legacy = { ...mixedSwap.legacy, amount: Amount.from(mixedSwap.legacy.amount) };
    const signed = await wallet().signSwapPreview(swap([bearer, legacy], 8, 2));
    expect(signed.inputs[1]!.witness).toBeUndefined();

    // NUT-00 lists [8, 2]. The SDK sorts outputs [2, 8]. Reuse the published
    // containers in wire order without rebuilding the transcript from SDK data.
    const { transcript, input, inputDigest } = mixedSwap;
    const signer = bearer.spend_info!.k!;
    const publishedOrder = CashuNip07.signTransaction(transcript, input, signer);
    expect(publishedOrder.hash).toBe(inputDigest);
    expect(verifies(publishedOrder.sig, inputDigest, bearer.secret)).toBe(true);
    const [v3, old, eight, two] = containers(transcript);
    const wireDigest = transactionInputDigest([v3!, old!, two!, eight!].join(''), input);
    expect(verifies(witnessOf(signed.inputs[0]!).signatures[0]!, wireDigest, bearer.secret)).toBe(
      true,
    );
  });
});

// Each NUT-00 container starts with a one-byte type and a two-byte big-endian length.
function containers(transcript: string) {
  const records: string[] = [];
  while (transcript.length) {
    const end = 6 + 2 * parseInt(transcript.slice(2, 6), 16);
    if (!Number.isFinite(end) || end > transcript.length)
      throw new Error('Invalid NUT-00 container');
    records.push(transcript.slice(0, end));
    transcript = transcript.slice(end);
  }
  return records;
}

function transactionInputDigest(transcript: string, input: string) {
  return bytesToHex(
    schnorr.utils.taggedHash(
      'Cashu_TransactionInput',
      sha256(hexToBytes(transcript)),
      sha256(hexToBytes(input)),
    ),
  );
}

describe('NUT-00 Mint and NUT-29 Batch Mint', () => {
  it('signs a partial draw of four with three already issued', async () => {
    const { privkey, pubkey } = batchQuotes[0];
    const quote = {
      quote: 'quote-mint-0004',
      pubkey,
      unit: 'sat',
      amount_paid: Amount.from(8),
      amount_issued: Amount.from(3),
    };
    const preview = await wallet().prepareMint(
      'bolt12',
      4,
      quote,
      { privkey },
      { type: 'custom', data: outputs(4) },
    );
    expect(verifies(preview.signature!, partialMintDigest, pubkey)).toBe(true);
  });

  it('signs each quote against its own input digest in a single batch', async () => {
    const entries = batchQuotes.map(({ quote, pubkey }, i) => {
      const amount = Amount.from(i === 0 ? 5 : 3);
      return {
        amount,
        quote: { quote, pubkey, unit: 'sat', amount_paid: amount, amount_issued: zero },
      };
    });
    const preview = await wallet().prepareBatchMint(
      'bolt11',
      entries,
      { privkey: batchQuotes.map((q) => q.privkey) },
      { type: 'custom', data: outputs(8) },
    );
    expect(preview.signatures).toHaveLength(2);
    batchQuotes.forEach(({ pubkey, inputDigest }, i) => {
      expect(verifies(preview.signatures![i]!, inputDigest, pubkey)).toBe(true);
    });
  });
});

describe('NUT-00 Melt', () => {
  const cases = [
    {
      name: 'without change',
      quote: 'quote-melt-0001',
      amount: 8,
      reserve: 0,
      change: [],
      digest: meltDigests.noChange,
    },
    {
      name: 'with two blank change outputs',
      quote: 'quote-melt-0002',
      amount: 5,
      reserve: 3,
      change: outputs(0, 0),
      digest: meltDigests.change,
    },
    ...feeOptions.map(({ fee_index }) => ({
      name: `with onchain fee index ${fee_index}`,
      quote: 'quote-melt-0003',
      amount: 5,
      feeIndex: fee_index,
      change: [],
      digest: fee_index === 0 ? meltDigests.fee0 : meltDigests.fee1,
    })),
  ];
  for (const vector of cases) {
    it(`signs the wire input ${vector.name}`, async () => {
      const { quote, amount, digest } = vector;
      const bearer = proof('bearer');
      const onchain = 'feeIndex' in vector;
      const method = onchain ? 'onchain' : 'bolt11';
      const calls: RequestOptions[] = [];
      const instance = wallet(undefined, async <T>(args: RequestOptions) => {
        calls.push(args);
        return { quote, amount, unit: 'sat', state: 'PENDING', expiry: 0 } as T;
      });
      const fees = onchain
        ? { fee_options: feeOptions }
        : { fee_reserve: Amount.from(vector.reserve) };
      await instance.completeMelt(
        {
          method,
          quote: { quote, amount: Amount.from(amount), ...fees },
          inputs: [bearer],
          outputData: vector.change,
        },
        undefined,
        onchain ? { extraPayload: { fee_index: vector.feeIndex } } : {},
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]!.endpoint).toBe(`${mintUrl}/v1/melt/${method}`);
      const body = parseRequestBody(calls[0]!.requestBody)!;
      expect(body.fee_index).toBe(onchain ? vector.feeIndex : undefined);
      const [input] = body.inputs as Proof[];
      expect(input).not.toHaveProperty('spend_info');
      expect(verifies(witnessOf(input!).signatures[0]!, digest, bearer.secret)).toBe(true);
    });
  }
});

describe('NUT-10 spending paths', () => {
  for (const leaves of [undefined, []]) {
    it(`allows only the key path when advertised leaves are ${leaves ? 'empty' : 'absent'}`, () => {
      const instance = wallet(leaves);
      const [bearer, locked] = instance.spendOptions([proof('bearer'), proof('refund')], {
        privkeys: refundKey,
        now: 1755561600,
      });
      expect(bearer).toMatchObject({ keyPath: true, spendable: true, keyPathHeldBy: 'bearer' });
      expect(locked).toMatchObject({
        keyPath: false,
        spendable: false,
        script: [{ blockedBy: 'unlisted' }],
      });
    });
  }

  it('binds the signature to the revealed after leaf', async () => {
    const leafHash = schnorr.utils.taggedHash('Cashu_NutrootLeaf', hexToBytes(refund.leaf));
    const scriptDigest = (input: string) =>
      bytesToHex(schnorr.utils.taggedHash('Cashu_NutrootScript', hexToBytes(input), leafHash));
    // NUT-10 uses an illustrative input digest. Check the rule against that
    // example first, then apply it to the SDK's actual Swap transcript.
    expect(scriptDigest(refund.inputDigest)).toBe(refund.scriptDigest);
    expect(verifies(refund.signature, refund.scriptDigest, refund.pubkey)).toBe(true);

    const instance = wallet(['0002']);
    const locked = proof('refund');
    const preview = swap([locked], 4, 4);
    const scriptPath = instance.planScriptPaths([locked], { privkeys: refundKey, now: 1755561600 });
    const { transcript } = ScriptPath.extractSwapPackage(preview, scriptPath);
    const digest = transactionInputDigest(transcript, containers(transcript)[0]!);
    const signed = await instance.signSwapPreview(preview, refundKey, { scriptPath });
    const { signatures, leaf } = witnessOf(signed.inputs[0]!);
    expect(leaf).toBe(refund.leaf);
    expect(verifies(signatures[0]!, scriptDigest(digest), refund.pubkey)).toBe(true);
    expect(verifies(signatures[0]!, digest, refund.pubkey)).toBe(false);
  });
});

describe('NUT-22 request-bound blind auth', () => {
  for (const { method, target, secret, digest } of blindAuth) {
    it(`signs ${method} ${target}`, async () => {
      const keyset = { id: keysetIds.auth, active: true, unit: 'auth', keys: authKeys };
      const auth = new AuthManager(mintUrl + '/Bitcoin', {
        request: async <T>({ endpoint }: RequestOptions) => {
          if (endpoint.endsWith('/info')) return testMintInfo as T;
          if (endpoint.endsWith('/keysets') || endpoint.endsWith('/keys'))
            return { keysets: [keyset] } as T;
          throw new Error(`Unexpected request to ${endpoint}`);
        },
      });
      // NUT-22 specifies the signing key but no BAT signature. C is opaque to
      // request signing and outside the transcript, so reuse a NUT-00 G1 value.
      auth.importPool([
        {
          id: keyset.id,
          amount: Amount.from(1),
          secret,
          C: tokens[0]!.C,
          spend_info: { k: '3'.padStart(64, '0') },
        },
      ]);
      const token = await auth.getBlindAuthToken({
        method,
        path: target,
        body: method === 'POST' ? 'illustrative request body' : undefined,
      });
      expect(token.startsWith('authA')).toBe(true);
      const bat = JSON.parse(Buffer.from(token.slice(5), 'base64url').toString());
      expect(bat).not.toHaveProperty('spend_info');
      expect(verifies(witnessOf(bat).signatures[0]!, digest, secret)).toBe(true);
    });
  }
});
