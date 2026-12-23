import {
  Amount,
  OutputData,
  Wallet,
  Mint,
  createBlindSignature,
  createNewMintKeys,
  hashToCurve,
  hashToCurveHex,
  pointFromHex,
  schnorrSignMessage,
  serializeMintKeys,
  type AmountLike,
  type MintKeys,
  type Proof,
} from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import { v3Proofs } from '../../../adapter-tests/src/fixtures/v3.ts';
import { ProofValidationError } from '../../models/Error.ts';
import { CashuReceiveRemote } from '../../infra/handlers/receive/CashuReceiveRemote.ts';
import type { MintRequestFn } from '../../infra/MintRequestProvider.ts';
import type { MintMetadata } from '../../mints/MintMetadata.ts';
import { createKeyChain } from '../../proofs/KeysetSelection.ts';
import { serializeOutputData, deserializeOutputData } from '../../utils.ts';
import { testMintInfo } from '../fixtures/MintMetadata.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';

const mintUrl = 'https://mint.test';
const mintKeys = createNewMintKeys(8, new Uint8Array(32).fill(2));
const keys: MintKeys = {
  id: mintKeys.keysetId,
  unit: 'sat',
  keys: serializeMintKeys(mintKeys.pubKeys),
};
const metadata: MintMetadata = {
  mint: {
    mintUrl,
    trusted: true,
    name: 'Test',
    mintInfo: testMintInfo,
    createdAt: 1,
    updatedAt: 1,
  },
  keysets: [
    {
      mintUrl,
      id: keys.id,
      keypairs: keys.keys,
      unit: 'sat',
      active: true,
      feePpk: 0,
      updatedAt: 1,
    },
  ],
};
type WireOutput = { id: string; amount: number; B_: string };

/** Compares outputs independent of whether an amount is an `Amount` or a wire number. */
function withNumericAmounts(outputs: ReadonlyArray<{ amount: AmountLike }>) {
  return outputs.map((output) => ({ ...output, amount: Amount.from(output.amount).toNumber() }));
}

function environment() {
  const calls: Array<{ endpoint: string; body?: Record<string, unknown> }> = [];
  const behavior = { restore: 'all', states: 'UNSPENT', swap: 'valid' };
  const sign = (output: WireOutput) => ({
    id: output.id,
    amount: output.amount,
    C_: createBlindSignature(
      pointFromHex(output.B_),
      mintKeys.privKeys[String(output.amount)]!,
      output.id,
    ).C_.toHex(true),
  });
  const request: MintRequestFn = async <T>(raw: Parameters<MintRequestFn>[0]): Promise<T> => {
    const input = { ...raw, requestBody: parseRequestBody(raw.requestBody) };
    calls.push({ endpoint: input.endpoint, body: input.requestBody });
    if (input.endpoint.endsWith('/swap')) {
      const outputs = input.requestBody!.outputs as WireOutput[];
      const signatures = outputs.map(sign);
      if (behavior.swap === 'short') signatures.pop();
      if (behavior.swap === 'wrong-id') signatures[0]!.id = 'wrong-id';
      if (behavior.swap === 'wrong-amount') signatures[0]!.amount = 128;
      return { signatures } as T;
    }
    if (input.endpoint.endsWith('/restore')) {
      let outputs = input.requestBody!.outputs as WireOutput[];
      if (behavior.restore === 'none') outputs = [];
      if (behavior.restore === 'partial') outputs = outputs.slice(0, 1);
      if (behavior.restore === 'duplicate') outputs = [outputs[0]!, outputs[0]!];
      if (behavior.restore === 'reverse') outputs = [...outputs].reverse();
      const signatures = outputs.map(sign);
      if (behavior.restore === 'mismatch') signatures.pop();
      if (behavior.restore === 'wrong-id')
        outputs = outputs.map((output) => ({ ...output, id: 'unexpected' }));
      return { outputs, signatures } as T;
    }
    if (input.endpoint.endsWith('/checkstate')) {
      let states = (input.requestBody!.Ys as string[]).map((Y) => ({
        Y,
        state: behavior.states === 'wrong-Y' ? 'SPENT' : behavior.states,
        witness: null,
      }));
      if (behavior.states === 'mixed') {
        states = states
          .map(({ Y, witness }) => ({ Y, witness, state: Y.length === 96 ? 'SPENT' : 'PENDING' }))
          .reverse();
      }
      if (behavior.states === 'short') states = [];
      if (behavior.states === 'missing-Y') return { states: [{ state: 'SPENT' }] } as T;
      if (behavior.states === 'wrong-Y') states[0]!.Y = 'other';
      return { states } as T;
    }
    throw new Error(`Unexpected protocol request: ${input.endpoint}`);
  };
  const remote = new CashuReceiveRemote(
    { getAuthProvider: () => undefined },
    { getRequestFn: () => request },
  );
  const outputData = serializeOutputData({
    keep: OutputData.createDeterministicData(7, new Uint8Array(64).fill(1), 0, keys),
    send: [],
  });
  const secret = JSON.stringify(['P2PK', { nonce: 'first', data: keys.keys['1'], tags: [] }]);
  const signature = schnorrSignMessage(secret, mintKeys.privKeys['1']!);
  const inputProofs: Proof[] = [
    {
      id: keys.id,
      amount: Amount.from(2),
      secret,
      C: keys.keys['1']!,
      witness: JSON.stringify({ signatures: [signature] }),
    },
    { id: keys.id, amount: Amount.from(4), secret: 'second', C: keys.keys['2']! },
    { id: keys.id, amount: Amount.from(1), secret: 'third', C: keys.keys['1']! },
  ];
  return {
    remote,
    calls,
    behavior,
    requestFn: request,
    request: { mintUrl, unit: 'sat', inputProofs, outputData },
  };
}

describe('Cashu Receive protocol', () => {
  it('sends only the witness and public input fields through the cashu-ts Swap transport', async () => {
    const env = environment();
    const proof = env.request.inputProofs[0]!;
    proof.spend_info = { k: 'wallet-only-input-key' };
    const session = env.remote.open(metadata, 'sat');
    await session.receive(env.request);
    const [call] = env.calls;
    expect(call?.endpoint).toEndWith('/swap');
    expect((call?.body?.inputs as Proof[])[0]?.witness).toBe(proof.witness);
    expect(JSON.stringify(call?.body)).not.toMatch(/spend_info|spendInfo|wallet-only-input-key/);
    expect(proof.spend_info.k).toBe('wallet-only-input-key');
  });

  it('submits identical input order, witnesses, and outputs on replay and unblinds with the saved keyset', async () => {
    const env = environment();
    // Rotation does not change which keys unblind the committed plan.
    const rotated = createNewMintKeys(8, new Uint8Array(32).fill(3));
    const session = env.remote.open(
      {
        ...metadata,
        keysets: [
          { ...metadata.keysets[0]!, active: false },
          {
            ...metadata.keysets[0]!,
            id: rotated.keysetId,
            keypairs: serializeMintKeys(rotated.pubKeys),
            active: true,
          },
        ],
      },
      'sat',
    );
    const proofs = await session.receive(env.request);
    expect(await session.receive(env.request)).toEqual(proofs);
    expect(env.calls[0]!.body).toEqual(env.calls[1]!.body);
    expect((env.calls[0]!.body!.inputs as Proof[]).map((proof) => proof.secret)).toEqual(
      env.request.inputProofs.map((proof) => proof.secret),
    );
    expect((env.calls[0]!.body!.inputs as Proof[])[0]!.witness).toBe(
      env.request.inputProofs[0]!.witness,
    );
    expect(withNumericAmounts(env.calls[0]!.body!.outputs as WireOutput[])).toEqual(
      withNumericAmounts(
        env.request.outputData.keep
          .map((output) => output.blindedMessage)
          .sort((a, b) => Amount.from(a.amount).compareTo(b.amount)),
      ),
    );
    for (const proof of proofs) {
      expect(proof.C).toBe(
        createBlindSignature(
          hashToCurve(new TextEncoder().encode(proof.secret)),
          mintKeys.privKeys[proof.amount.toString()]!,
          keys.id,
        ).C_.toHex(true),
      );
    }
  });

  it('replays legacy Wallet.receive requests with the original wire serialization', async () => {
    const env = environment();
    const wallet = new Wallet(new Mint(mintUrl, { customRequest: env.requestFn }), { unit: 'sat' });
    wallet.loadMintFromCache(
      metadata.mint.mintInfo,
      createKeyChain(mintUrl, 'sat', metadata.keysets).cache,
    );
    await wallet.receive(
      { mint: mintUrl, unit: 'sat', proofs: env.request.inputProofs },
      { keysetId: keys.id },
      { type: 'custom', data: deserializeOutputData(env.request.outputData).keep },
    );
    await env.remote.open(metadata, 'sat').receive(env.request);
    expect(env.calls[0]!.body).toEqual(env.calls[1]!.body);
  });

  it.each(['short', 'wrong-id', 'wrong-amount'])('rejects %s swap signatures', async (kind) => {
    const env = environment();
    env.behavior.swap = kind;
    await expect(env.remote.open(metadata, 'sat').receive(env.request)).rejects.toThrow();
  });

  it('restores by blinded-message identity and retains spent outputs for the coordinator', async () => {
    const env = environment();
    const session = env.remote.open(metadata, 'sat');
    const issued = await session.receive(env.request);
    env.behavior.restore = 'reverse';
    env.behavior.states = 'SPENT';
    const restored = await session.restoreOutputs(env.request.outputData);
    expect(restored).toEqual([...issued].reverse());
    expect(
      (await session.checkProofStates(restored)).every((state) => state.state === 'SPENT'),
    ).toBe(true);
  });

  it.each(['duplicate', 'mismatch', 'wrong-id'])(
    'rejects %s Restore evidence instead of treating it as absent issuance',
    async (kind) => {
      const env = environment();
      env.behavior.restore = kind;
      await expect(
        env.remote.open(metadata, 'sat').restoreOutputs(env.request.outputData),
      ).rejects.toThrow();
    },
  );

  it('distinguishes an empty Restore from a partial one', async () => {
    const env = environment();
    const session = env.remote.open(metadata, 'sat');
    env.behavior.restore = 'none';
    expect(await session.restoreOutputs(env.request.outputData)).toEqual([]);
    env.behavior.restore = 'partial';
    expect(await session.restoreOutputs(env.request.outputData)).toHaveLength(1);
  });

  it('batches proof-state checks at the SDK default limit', async () => {
    const env = environment();
    const proofs = Array.from({ length: 505 }, (_, i) => ({
      ...env.request.inputProofs[0]!,
      secret: `input-${i}`,
    }));
    expect(await env.remote.open(metadata, 'sat').checkProofStates(proofs)).toHaveLength(505);
    expect(env.calls.map((call) => (call.body!.Ys as string[]).length)).toEqual([500, 5]);
  });

  it('returns mixed states in proof order even when the mint reverses its response', async () => {
    const env = environment();
    const session = env.remote.open(metadata, 'sat');
    env.behavior.states = 'mixed';
    const legacy = env.request.inputProofs[0]!;
    const { bearer } = v3Proofs();
    expect(legacy.id).toStartWith('01');
    for (const proofs of [
      [legacy, bearer],
      [bearer, legacy],
    ]) {
      const states = await session.checkProofStates(proofs);
      expect(states).toMatchObject(
        proofs.map(({ id, secret }) => ({
          Y: hashToCurveHex(secret, id),
          state: id === legacy.id ? 'PENDING' : 'SPENT',
        })),
      );
    }
    for (const { body } of env.calls) expect(Object.keys(body!)).toEqual(['Ys']);
  });

  it.each(['wrong-Y', 'missing-Y', 'short', 'UNKNOWN'])('rejects %s evidence', async (kind) => {
    const env = environment();
    env.behavior.states = kind;
    await expect(
      env.remote.open(metadata, 'sat').checkProofStates([env.request.inputProofs[0]!]),
    ).rejects.toThrow();
  });

  it.each([{ id: '' }, { secret: '' }, { id: '02abcd' }])(
    'rejects %o before sending',
    async (invalid) => {
      const env = environment();
      const proof = { ...env.request.inputProofs[0]!, ...invalid };
      await expect(
        env.remote.open(metadata, 'sat').checkProofStates([proof]),
      ).rejects.toBeInstanceOf(ProofValidationError);
      expect(env.calls).toHaveLength(0);
    },
  );
});
