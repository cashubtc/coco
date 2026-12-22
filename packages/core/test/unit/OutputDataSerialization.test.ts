import { Amount, OutputData } from '@cashu/cashu-ts';
import { describe, expect, it, mock } from 'bun:test';

import {
  v3Blinder,
  v3Id,
  v3Keys,
  v3Proofs,
  v3Seed,
  v3Signature,
  verifiesV3Swap,
} from '../../../adapter-tests/src/fixtures/v3.ts';
import type { OutputDataLike } from '../../index.ts';
import { deserializeOutput, serializeOutput } from '../../utils.ts';

describe('OutputData serialization', () => {
  it('unblinds a saved NUT-13 output and signs the NUT-00 v3 Swap after a JSON restart', async () => {
    const output = OutputData.createSingleDeterministicData(8, v3Seed, 0, v3Id);
    const signature = v3Signature(output.blindedMessage.B_);
    const serialized = JSON.parse(JSON.stringify(serializeOutput(output)));
    expect(serialized.blindingFactor).toBe(v3Blinder);
    const reopened = deserializeOutput(serialized);
    const proof = reopened.toProof(signature, v3Keys);
    const { bearer } = v3Proofs();
    expect(proof.secret).toBe(bearer.secret);
    expect(proof.C).toBe(bearer.C);
    expect(reopened.spendInfo).toEqual(bearer.spend_info);
    expect(proof.spend_info).toEqual(bearer.spend_info);
    expect(await verifiesV3Swap(proof)).toBe(true);
  });

  it('accepts legacy structural output data and preserves ephemeralE and hex blinders', () => {
    const output = {
      blindedMessage: {
        amount: Amount.from(21),
        id: '0000000000000001',
        B_: 'custom-blinded-message',
      },
      blindingFactor: 0xabcdn,
      secret: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      ephemeralE: 'custom-ephemeral-e',
      toProof: mock(() => {
        throw new Error('custom toProof must not survive reconstruction');
      }),
    } satisfies OutputDataLike;

    const serialized = serializeOutput(output);
    expect('spendInfo' in serialized).toBe(false);
    expect(serialized.blindingFactor).toBe('abcd');
    const reconstructed = deserializeOutput(JSON.parse(JSON.stringify(serialized)));

    expect(reconstructed.spendInfo).toBeUndefined();
    expect(serialized.ephemeralE).toBe('custom-ephemeral-e');
    expect(reconstructed.ephemeralE).toBe('custom-ephemeral-e');
    expect(reconstructed.blindedMessage).toEqual(output.blindedMessage);
    expect(reconstructed.blindingFactor).toBe(output.blindingFactor);
    expect(reconstructed.secret).toEqual(output.secret);
    expect(reconstructed).not.toBe(output);
  });
});
