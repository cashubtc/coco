import { Keyset as CashuKeyset, deriveKeysetId, pointFromHexG2 } from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import { v3Id, v3Keys } from '../../../adapter-tests/src/fixtures/v3.ts';
import { validateKeyset, validateKeysetMetadata } from '../../proofs/KeysetValidation.ts';
import {
  expiringKeysetVector,
  testLegacyMintKeysetId,
  testMintKeypairs,
} from '../fixtures/MintMetadata.ts';

const v1 = { id: testLegacyMintKeysetId(), unit: 'sat', feePpk: 0, keypairs: testMintKeypairs };
const v3 = { ...v1, id: v3Id, keypairs: v3Keys.keys };

describe('NUT-02 keyset verification', () => {
  it('accepts v1 and historical base64 IDs only with the original keys', () => {
    const historical = deriveKeysetId(testMintKeypairs, { isDeprecatedBase64: true });
    for (const id of [v1.id, historical]) {
      expect(validateKeyset({ ...v1, id, feePpk: 25, unit: 'usd' })).toBe(true);
      expect(validateKeyset({ ...v1, id, keypairs: expiringKeysetVector.keypairs })).toBe(false);
    }
  });

  it('verifies the lowercase unit, fee and final expiry of the NUT-02 v2 vector', () => {
    expect(validateKeyset({ ...expiringKeysetVector, unit: 'SAT' })).toBe(true);
    for (const change of [{ unit: 'usd' }, { feePpk: 0 }, { finalExpiry: undefined }]) {
      expect(validateKeyset({ ...expiringKeysetVector, ...change })).toBe(false);
    }
  });

  it('commits v3 keys, canonical unit and fee independently of expiry', () => {
    expect(validateKeyset(v3)).toBe(true);
    expect(validateKeyset({ ...v3, finalExpiry: 1 })).toBe(true);
    const keys = v3.keypairs;
    const unit = 'usd-cents_v2';
    const id = deriveKeysetId(keys, { versionByte: 2, unit, input_fee_ppk: 100 });
    expect(validateKeyset({ ...v3, id, unit, feePpk: 100, finalExpiry: 0 })).toBe(true);
    for (const change of [
      { unit: 'SAT' },
      { unit: ' sat ' },
      { unit: 'usd' },
      { unit: '' },
      { unit: 'sat|fee' },
      { feePpk: 1 },
      { keypairs: { ...keys, 1: keys[2], 2: keys[1] } },
    ])
      expect(validateKeyset({ ...v3, ...change })).toBe(false);
  });

  it('rejects short, malformed, uppercase and unknown-version IDs', () => {
    for (const id of [
      '',
      '00',
      v1.id + '00',
      v1.id.toUpperCase(),
      expiringKeysetVector.id.slice(0, 16),
      v3Id.slice(0, 16),
      v3Id.slice(0, 64),
      v3Id.toUpperCase(),
      v3Id.slice(0, -1) + 'z',
      '03' + v3Id.slice(2),
      'ff' + v3Id.slice(2),
    ])
      expect(validateKeysetMetadata({ ...v3, id })).toBe(false);
  });

  it('rejects bad metadata even where those fields are not committed', () => {
    for (const unit of ['', ' ', 'sat|fee']) expect(validateKeyset({ ...v1, unit })).toBe(false);
    for (const value of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(validateKeyset({ ...v1, feePpk: value })).toBe(false);
      expect(validateKeyset({ ...v3, finalExpiry: value })).toBe(false);
    }
  });

  it('rejects missing, duplicate and excessive denomination keys', () => {
    const key = testMintKeypairs[1];
    for (const keypairs of [
      {},
      { 1: key, 2: key.toUpperCase() },
      Object.fromEntries(Array.from({ length: 257 }, (_, index) => [index + 1, key])),
    ]) {
      const id = deriveKeysetId(keypairs, { versionByte: 0 });
      expect(validateKeyset({ ...v1, keypairs, id })).toBe(false);
    }
    const duplicate = { 1: v3Keys.keys[1], 2: v3Keys.keys[1] };
    const id = deriveKeysetId(duplicate, { versionByte: 2 });
    expect(validateKeyset({ ...v3, id, keypairs: duplicate })).toBe(false);
  });

  it('checks a single denomination even when deriving the ID requires no sorting', () => {
    const key = testMintKeypairs[1];
    const id = deriveKeysetId({ 1: key }, { versionByte: 0 });
    for (const amount of ['0', '01', '-1', 'invalid', '18446744073709551616'])
      expect(validateKeyset({ ...v1, id, keypairs: { [amount]: key } })).toBe(false);
  });

  it('rejects invalid secp256k1 points even when the keys derive the ID', () => {
    for (const hex of [
      '02' + '00'.repeat(32),
      '04' + '11'.repeat(64),
      testMintKeypairs[1].slice(2),
    ]) {
      const keypairs = { 1: testMintKeypairs[1], 2: hex };
      for (const options of [
        { versionByte: 0 },
        { versionByte: 1 },
        { isDeprecatedBase64: true },
      ]) {
        const id = deriveKeysetId(keypairs, options);
        expect(CashuKeyset.verifyKeysetId({ id, unit: 'sat', keys: keypairs })).toBe(true);
        expect(validateKeyset({ ...v1, keypairs, id })).toBe(false);
      }
    }
  });

  it.each([
    ['uppercase', v3Keys.keys[1].toUpperCase()],
    ['uncompressed', pointFromHexG2(v3Keys.keys[1]).toHex(false)],
    ['non-canonical coordinate', '9f' + 'ff'.repeat(47) + '00'.repeat(48)],
    ['off-curve', '80' + '00'.repeat(95)],
    ['infinity', 'c0' + '00'.repeat(95)],
    ['outside the prime-order subgroup', '80' + '00'.repeat(94) + '02'],
  ] as const)('rejects a matching v3 ID over a G2 key that is %s', (_reason, hex) => {
    const keypairs = { 1: hex, 2: v3Keys.keys[2] };
    const id = deriveKeysetId(keypairs, { versionByte: 2 });
    expect(CashuKeyset.verifyKeysetId({ id, unit: 'sat', keys: keypairs })).toBe(true);
    expect(validateKeyset({ ...v3, keypairs, id })).toBe(false);
  });
});
