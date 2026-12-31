import {
  Amount,
  OutputData,
  createBlindSignature,
  createNewMintKeys,
  hashToCurve,
  hashToCurveHex,
  pointFromHex,
  serializeMintKeys,
  sumProofs,
  type MintKeys,
  type Proof,
} from '@cashu/cashu-ts';
import { describe, expect, it, mock, spyOn } from 'bun:test';
import { v3Proofs } from '../../../adapter-tests/src/fixtures/v3.ts';
import { CashuSendRemote } from '../../infra/handlers/send/CashuSendRemote.ts';
import type { MintRequestFn } from '../../infra/MintRequestProvider.ts';
import type { MintMetadata } from '../../mints/MintMetadata.ts';
import { MintOperationError, ProofValidationError } from '../../models/Error.ts';
import { getProofStateInputsFromSerializedOutputs, serializeOutputData } from '../../utils.ts';
import { testMintInfo } from '../fixtures/MintMetadata.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';

const mintUrl = 'https://mint.test';
const unit = 'sat';
const seed = new Uint8Array(64).fill(1);
const keyset = createNewMintKeys(8, new Uint8Array(32).fill(2));
const keys: MintKeys = { id: keyset.keysetId, unit, keys: serializeMintKeys(keyset.pubKeys) };
const metadata: MintMetadata = {
  mint: {
    mintUrl,
    name: 'Test Mint',
    trusted: true,
    mintInfo: testMintInfo,
    createdAt: 1,
    updatedAt: 1,
  },
  keysets: [
    { mintUrl, id: keys.id, unit, keypairs: keys.keys, active: true, feePpk: 0, updatedAt: 1 },
  ],
};

function inputProof(secret = 'synthetic-input', amount = 16): Proof {
  const signature = createBlindSignature(
    hashToCurve(new TextEncoder().encode(secret)),
    keyset.privKeys[String(amount)]!,
    keys.id,
  );
  return { id: keys.id, secret, amount: Amount.from(amount), C: signature.C_.toHex(true) };
}

type WireOutput = { id: string; amount: number; B_: string };
function sign(outputs: WireOutput[], signingKeyset = keyset) {
  return outputs.map((output) => {
    const signature = createBlindSignature(
      pointFromHex(output.B_),
      signingKeyset.privKeys[String(output.amount)]!,
      output.id,
    );
    return { id: output.id, amount: output.amount, C_: signature.C_.toHex(true) };
  });
}

type RestoreResponse = { outputs: WireOutput[]; signatures: ReturnType<typeof sign> };
function environment(
  signingKeyset = keyset,
  mintBehavior: {
    restore?: (complete: RestoreResponse) => RestoreResponse;
    proofState?: 'UNSPENT' | 'PENDING' | 'SPENT' | 'INVALID';
    /** The mint's answer to a swap, instead of signing its outputs. */
    swapRejection?: MintOperationError;
  } = {},
) {
  const calls: Array<{ endpoint: string; body?: Record<string, unknown> }> = [];
  const request: MintRequestFn = async <T>({
    endpoint,
    requestBody: rawBody,
  }: Parameters<MintRequestFn>[0]): Promise<T> => {
    const requestBody = parseRequestBody(rawBody);
    calls.push({ endpoint, body: requestBody });
    if (endpoint.endsWith('/swap') && mintBehavior.swapRejection) throw mintBehavior.swapRejection;
    if (endpoint.endsWith('/swap'))
      return { signatures: sign(requestBody!.outputs as WireOutput[], signingKeyset) } as T;
    if (endpoint.endsWith('/restore')) {
      const complete = {
        outputs: requestBody!.outputs as WireOutput[],
        signatures: sign(requestBody!.outputs as WireOutput[], signingKeyset),
      };
      return (mintBehavior.restore?.(complete) ?? complete) as T;
    }
    if (endpoint.endsWith('/checkstate'))
      return {
        states: (requestBody!.Ys as string[]).map((Y) => ({
          Y,
          state: mintBehavior.proofState ?? 'UNSPENT',
        })),
      } as T;
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };
  const mint = {
    getAuthProvider: () => undefined,
    fetchMintInfo: mock(async () => testMintInfo),
    fetchKeysets: mock(async () => ({
      keysets: [{ id: keys.id, unit, active: true, input_fee_ppk: 0 }],
    })),
    fetchKeysForId: mock(async () => keys.keys),
  };
  return { remote: new CashuSendRemote(mint, { getRequestFn: () => request }), calls, mint };
}

describe('CashuSendRemote', () => {
  it('checks mixed proof states without forwarding private fields', async () => {
    const { remote, calls } = environment();
    const proofs = [v3Proofs().bearer, inputProof()];
    expect(proofs[1]!.id).toStartWith('01');
    const states = await remote.open(metadata, unit).checkProofStates(proofs);
    const ys = proofs.map(({ id, secret }) => hashToCurveHex(secret, id));
    expect(states.map(({ Y }) => Y)).toEqual(ys);
    expect(calls[0]?.body).toEqual({ Ys: expect.arrayContaining(ys) });
  });

  it('rejects invalid check states and malformed inputs', async () => {
    const { remote, calls } = environment(keyset, { proofState: 'INVALID' });
    const session = remote.open(metadata, unit);
    await expect(session.checkProofStates([inputProof()])).rejects.toBeInstanceOf(
      ProofValidationError,
    );
    await expect(
      session.checkProofStates([{ id: '02ab', secret: 'invalid' }]),
    ).rejects.toBeInstanceOf(ProofValidationError);
    expect(calls).toHaveLength(1);
  });

  it.each(['default', 'p2pk'] as const)(
    'replays the identical %s swap request after losing a cached response',
    async (method) => {
      const inputs = [inputProof('input-a', 2), inputProof('input-b', 2)];
      const keep = OutputData.createDeterministicData(Amount.from(1), seed, 0, keys);
      const send =
        method === 'default'
          ? OutputData.createDeterministicData(Amount.from(3), seed, 1, keys)
          : OutputData.createP2PKData(
              { kind: 'P2PK', data: keys.keys['1']! },
              Amount.from(3),
              keys,
            );
      const swapRequest = {
        mintUrl,
        unit,
        amount: Amount.from(3),
        inputProofs: inputs,
        outputData: serializeOutputData({ keep, send }),
      };
      const bodies: string[] = [];
      const cache = new Map<string, { signatures: ReturnType<typeof sign> }>();
      const request: MintRequestFn = async <T>({
        endpoint,
        requestBody: rawBody,
      }: Parameters<MintRequestFn>[0]): Promise<T> => {
        expect(endpoint).toBe(`${mintUrl}/v1/swap`);
        // A pre-serialized body is already the bytes the mint would see; keep it as the cache key.
        const body = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
        const requestBody = parseRequestBody(rawBody);
        bodies.push(body);
        const cached = cache.get(body);
        if (cached) return cached as T;
        if (cache.size > 0) throw new Error('Inputs already spent; cached response missed');
        cache.set(body, { signatures: sign(requestBody!.outputs as WireOutput[]) });
        throw new Error('Swap response lost');
      };
      const remote = new CashuSendRemote(
        { getAuthProvider: () => undefined },
        { getRequestFn: () => request },
      );
      const random = spyOn(Math, 'random').mockReturnValue(0);
      try {
        await expect(remote.open(metadata, unit).swap(swapRequest)).rejects.toThrow(
          'Swap response lost',
        );
        random.mockReturnValue(0.999);
        const result = await remote.open(metadata, unit).swap(swapRequest);
        expect(bodies).toHaveLength(2);
        expect(bodies[1]).toBe(bodies[0]);
        expect(JSON.parse(bodies[0]!).inputs.map((proof: Proof) => proof.secret)).toEqual(
          inputs.map((proof) => proof.secret),
        );
        expect(sumProofs(result.send).toString()).toBe('3');
        expect(sumProofs(result.keep).toString()).toBe('1');
      } finally {
        random.mockRestore();
      }
    },
  );

  it('hands back the mint error for a keyset rejection of a reclaim and never loads keysets', async () => {
    const { remote, calls } = environment(keyset, {
      swapRejection: new MintOperationError(12002, 'Keyset is inactive'),
    });
    const outputData = serializeOutputData({
      keep: OutputData.createDeterministicData(Amount.from(8), seed, 0, keys),
      send: [],
    });

    const error = await remote
      .open(metadata, unit)
      .reclaim({ mintUrl, unit, inputProofs: [inputProof('input', 8)], outputData })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MintOperationError);
    expect((error as MintOperationError).code).toBe(12002);
    // Strict cached keysets: the wallet asks the mint for no keyset or key after the rejection.
    expect(calls.map((call) => call.endpoint)).toEqual([`${mintUrl}/v1/swap`]);
  });

  it.each(['swap', 'reclaim'] as const)(
    'unblinds %s with the persisted output keyset when another active keyset is cheaper',
    async (operation) => {
      const original = createNewMintKeys(8, new Uint8Array(32).fill(3), {
        input_fee_ppk: 1000,
      });
      const originalKeys: MintKeys = {
        id: original.keysetId,
        unit,
        keys: serializeMintKeys(original.pubKeys),
      };
      const keep = OutputData.createDeterministicData(
        Amount.from(operation === 'swap' ? 8 : 16),
        seed,
        0,
        originalKeys,
      );
      const send =
        operation === 'swap'
          ? OutputData.createDeterministicData(Amount.from(8), seed, keep.length, originalKeys)
          : [];
      const outputData = serializeOutputData({ keep, send });
      const { remote, calls } = environment(original);
      const session = remote.open(
        {
          ...metadata,
          keysets: [
            ...metadata.keysets,
            {
              mintUrl,
              id: originalKeys.id,
              unit,
              keypairs: originalKeys.keys,
              active: true,
              feePpk: 1000,
              updatedAt: 1,
            },
          ],
        },
        unit,
      );
      // Inputs belong to the cheaper keyset. Only the output plan determines unblinding keys.
      const result =
        operation === 'swap'
          ? await session.swap({
              mintUrl,
              unit,
              amount: Amount.from(8),
              inputProofs: [inputProof()],
              outputData,
            })
          : {
              keep: await session.reclaim({
                mintUrl,
                unit,
                inputProofs: [inputProof()],
                outputData,
              }),
              send: [],
            };
      expect(calls).toHaveLength(1);
      expect(sumProofs([...result.keep, ...result.send]).toString()).toBe('16');
      for (const proof of [...result.keep, ...result.send]) {
        const expected = createBlindSignature(
          hashToCurve(new TextEncoder().encode(proof.secret)),
          original.privKeys[proof.amount.toString()]!,
          originalKeys.id,
        );
        expect(proof.id).toBe(originalKeys.id);
        expect(proof.C).toBe(expected.C_.toHex(true));
      }
      expect((calls[0]!.body!.outputs as WireOutput[]).map((output) => output.B_).sort()).toEqual(
        [...keep, ...send].map((output) => output.blindedMessage.B_).sort(),
      );
    },
  );

  it.each(['swap', 'reclaim'] as const)(
    'rejects invalid %s output keysets before contacting the mint',
    async (operation) => {
      const outputs = serializeOutputData({
        keep: OutputData.createDeterministicData(Amount.from(8), seed, 0, keys),
        send: OutputData.createDeterministicData(Amount.from(8), seed, 1, keys),
      });
      const missing = {
        ...outputs.keep[0]!,
        blindedMessage: { ...outputs.keep[0]!.blindedMessage, id: '' },
      };
      const different = {
        ...outputs.send[0]!,
        blindedMessage: { ...outputs.send[0]!.blindedMessage, id: 'different-keyset' },
      };
      const mixed =
        operation === 'swap'
          ? { keep: outputs.keep, send: [different] }
          : { keep: [...outputs.keep, different], send: [] };
      for (const outputData of [{ keep: [], send: [] }, { keep: [missing], send: [] }, mixed]) {
        const { remote, calls } = environment();
        const session = remote.open(metadata, unit);
        await expect(
          (async () =>
            operation === 'swap'
              ? session.swap({
                  mintUrl,
                  unit,
                  amount: Amount.from(8),
                  inputProofs: [inputProof()],
                  outputData,
                })
              : session.reclaim({ mintUrl, unit, inputProofs: [inputProof()], outputData }))(),
        ).rejects.toBeInstanceOf(ProofValidationError);
        expect(calls).toHaveLength(0);
      }
    },
  );

  it.each(['default', 'p2pk'] as const)(
    'submits fixed %s outputs and unblinds without seed access or additional metadata calls',
    async (method) => {
      const { remote, calls } = environment();
      const keep = OutputData.createDeterministicData(Amount.from(8), seed, 0, keys);
      const send =
        method === 'default'
          ? OutputData.createDeterministicData(Amount.from(8), seed, 1, keys)
          : OutputData.createP2PKData(
              { kind: 'P2PK', data: keys.keys['1']! },
              Amount.from(8),
              keys,
            );
      const outputData = serializeOutputData({ keep, send });
      const session = remote.open(metadata, unit);
      const result = await session.swap({
        mintUrl,
        unit,
        amount: Amount.from(8),
        inputProofs: [inputProof()],
        outputData,
      });
      expect(sumProofs(result.keep).toString()).toBe('8');
      expect(sumProofs(result.send).toString()).toBe('8');
      expect(result.send[0]!.secret).toBe(new TextDecoder().decode(send[0]!.secret));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.endpoint).toBe(`${mintUrl}/v1/swap`);
      expect((calls[0]!.body!.outputs as WireOutput[]).map((output) => output.B_).sort()).toEqual(
        [...keep, ...send].map((output) => output.blindedMessage.B_).sort(),
      );
      const states = await session.checkProofStates(result.send);
      expect(states.map((state) => state.state)).toEqual(['UNSPENT']);
    },
  );

  it('checks a saved P2PK allocation without proof signatures or amounts', async () => {
    const { remote, calls } = environment();
    const send = OutputData.createP2PKData(
      { kind: 'P2PK', data: keys.keys['1']! },
      Amount.from(8),
      keys,
    );
    const inputs = getProofStateInputsFromSerializedOutputs(
      serializeOutputData({ keep: [], send }).send,
    );

    const states = await remote.open(metadata, unit).checkProofStates(inputs);

    expect(inputs).toEqual([{ id: keys.id, secret: new TextDecoder().decode(send[0]!.secret) }]);
    expect(states.map((state) => state.state)).toEqual(['UNSPENT']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.endpoint).toBe(`${mintUrl}/v1/checkstate`);
    expect(calls[0]!.body!.Ys).toEqual(states.map((state) => state.Y));
  });

  it('restores and reclaims only the supplied output plan', async () => {
    const { remote, calls } = environment();
    const keep = OutputData.createDeterministicData(Amount.from(16), seed, 0, keys);
    const outputData = serializeOutputData({ keep, send: [] });
    const session = remote.open(metadata, unit);
    const reclaimed = await session.reclaim({
      mintUrl,
      unit,
      inputProofs: [inputProof()],
      outputData,
    });
    const restored = await session.restoreOutputs(outputData);
    expect(restored).toEqual(reclaimed);
    expect(sumProofs(restored).toString()).toBe('16');
    expect(calls.map((call) => call.endpoint)).toEqual([
      `${mintUrl}/v1/swap`,
      `${mintUrl}/v1/restore`,
      `${mintUrl}/v1/checkstate`,
    ]);
  });
});

describe('CashuSendRemote strict Restore', () => {
  // Two outputs (1 and 2), so a partial answer can be told from a complete one.
  const outputData = () =>
    serializeOutputData({
      keep: OutputData.createDeterministicData(Amount.from(3), seed, 0, keys),
      send: [],
    });
  const strictRestore = (mintBehavior: Parameters<typeof environment>[1]) =>
    environment(keyset, mintBehavior)
      .remote.open(metadata, unit)
      .restoreOutputs(outputData(), { requireComplete: true });

  it('returns every output when the mint signed all of them and none is spent', async () => {
    const restored = await strictRestore({});

    expect(restored).toHaveLength(2);
    expect(sumProofs(restored).toString()).toBe('3');
  });

  it('returns nothing only when the mint reports no output and no signature', async () => {
    const { remote, calls } = environment(keyset, {
      restore: () => ({ outputs: [], signatures: [] }),
    });

    const restored = await remote
      .open(metadata, unit)
      .restoreOutputs(outputData(), { requireComplete: true });

    expect(restored).toEqual([]);
    expect(calls.map((call) => call.endpoint)).toEqual([`${mintUrl}/v1/restore`]);
  });

  it.each([
    [
      'only some of the outputs',
      (complete: RestoreResponse) => ({
        outputs: complete.outputs.slice(0, 1),
        signatures: complete.signatures.slice(0, 1),
      }),
      'incomplete output set',
    ],
    [
      'the same output twice',
      (complete: RestoreResponse) => ({
        outputs: [complete.outputs[0]!, complete.outputs[0]!],
        signatures: [complete.signatures[0]!, complete.signatures[0]!],
      }),
      'duplicate output',
    ],
    [
      'signatures for other amounts',
      (complete: RestoreResponse) => ({
        outputs: complete.outputs,
        signatures: [complete.signatures[1]!, complete.signatures[0]!],
      }),
      'does not match the persisted output',
    ],
  ] as const)('rejects a response with %s', async (_case, restore, message) => {
    await expect(strictRestore({ restore })).rejects.toThrow(message);
    await expect(strictRestore({ restore })).rejects.toBeInstanceOf(ProofValidationError);
  });

  it.each(['SPENT', 'PENDING'] as const)(
    'rejects restored outputs the mint reports %s instead of returning nothing',
    async (proofState) => {
      await expect(strictRestore({ proofState })).rejects.toThrow('not all confirmed unspent');

      // Without the option the same answer is filtered to an empty result.
      const filtered = await environment(keyset, { proofState })
        .remote.open(metadata, unit)
        .restoreOutputs(outputData());
      expect(filtered).toEqual([]);
    },
  );
});
