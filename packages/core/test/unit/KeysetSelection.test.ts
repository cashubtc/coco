import { deriveKeysetId } from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import { legacyMintPlan, v3Keys } from '../../../adapter-tests/src/fixtures/v3.ts';
import { ProofValidationError } from '../../models/Error.ts';
import type { Keyset } from '../../models/Keyset.ts';
import {
  assertUniformMintOutputKeysets,
  checkOutputKeysets,
  selectActiveOutputKeyset,
  type OutputKeysetPolicy,
} from '../../proofs/KeysetSelection.ts';
import { testMintKeypairs, testMintKeysetId } from '../fixtures/MintMetadata.ts';

const mintUrl = 'https://mint.test';
const v2: Keyset = {
  mintUrl,
  id: testMintKeysetId(),
  unit: 'sat',
  keypairs: testMintKeypairs,
  active: true,
  feePpk: 0,
  updatedAt: 0,
};
const v3 = {
  ...v2,
  id: deriveKeysetId(v3Keys.keys, { versionByte: 2, input_fee_ppk: 100 }),
  keypairs: v3Keys.keys,
  feePpk: 100,
};
const bearer = { allowV3: true };
const legacy = { allowV3: false };
const select = (keysets: Keyset[], policy: OutputKeysetPolicy = bearer) =>
  selectActiveOutputKeyset(mintUrl, 'sat', keysets, policy);

describe('output keyset eligibility', () => {
  it('filters incompatible candidates before preferring newer versions over lower fees', () => {
    expect(select([v3, v2], legacy).id).toBe(v2.id);
    expect(select([v2, v3], bearer).id).toBe(v3.id);
    expect(() => select([v3, { ...v2, active: false }], legacy)).toThrow(ProofValidationError);
  });

  it('only considers an eligible pinned keyset, even when a better candidate exists', () => {
    const pinned = { ...bearer, requiredKeysetId: v2.id };
    expect(select([v3, v2], pinned).id).toBe(v2.id);
    expect(() => select([v3], pinned)).toThrow(ProofValidationError);
    expect(() => select([v3, { ...v2, active: false }], pinned)).toThrow(ProofValidationError);
    expect(() => select([v3, v2], { ...legacy, requiredKeysetId: v3.id })).toThrow(
      ProofValidationError,
    );
  });

  it('orders within a version by fee then latest expiry, without consulting the local clock', () => {
    const expiring = (finalExpiry: number, feePpk = 0) => ({
      ...v2,
      feePpk,
      finalExpiry,
      id: testMintKeysetId('sat', { expiry: finalExpiry, input_fee_ppk: feePpk }),
    });
    const first = expiring(1);
    const later = expiring(2);
    expect(select([first, expiring(3, 10), later]).id).toBe(later.id);
    expect(select([later, v2]).id).toBe(v2.id);
  });

  it('normalizes historical blank units without normalizing away invalid v3 metadata', () => {
    expect(
      select([
        { ...v2, unit: '  ' },
        { ...v3, unit: 'SAT' },
      ]).id,
    ).toBe(v2.id);
    expect(() => select([{ ...v3, unit: '' }])).toThrow(ProofValidationError);
  });

  it('skips malformed points, historical IDs, unverified metadata and mismatched units', () => {
    const badKeys = { 1: '80' + '00'.repeat(95) };
    const invalid = [
      { ...v2, id: deriveKeysetId(testMintKeypairs, { isDeprecatedBase64: true }) },
      { ...v2, keypairs: badKeys, id: deriveKeysetId(badKeys, { versionByte: 2 }) },
      { ...v3, id: '03' + v3.id.slice(2) },
      { ...v3, feePpk: 0 },
      { ...v3, unit: 'usd' },
      { ...v3, mintUrl: 'https://other.test' },
    ];
    expect(select([...invalid, v2]).id).toBe(v2.id);
    for (const keyset of invalid) {
      expect(() => select([keyset])).toThrow(ProofValidationError);
      expect(() =>
        checkOutputKeysets(mintUrl, [{ ...keyset, active: false }], 'sat', [keyset.id], bearer),
      ).toThrow(ProofValidationError);
    }
  });

  it('classifies retirement only after the whole request verifies and is eligible', () => {
    const retired = [v2, v3].map((keyset) => ({ ...keyset, active: false }));
    const ids = retired.map(({ id }) => id);
    expect(checkOutputKeysets(mintUrl, retired, 'sat', ids, bearer)).toEqual(ids);
    expect(() => checkOutputKeysets(mintUrl, retired, 'sat', ids, legacy)).toThrow(
      ProofValidationError,
    );
    expect(() => checkOutputKeysets(mintUrl, retired, 'sat', [...ids, 'missing'], bearer)).toThrow(
      ProofValidationError,
    );
  });

  it('requires a single signing keyset for Mint and Batch Mint, even when locked', () => {
    const output = legacyMintPlan.keep[0]!;
    const keep = [v2, v3].map(({ id }) => ({
      ...output,
      blindedMessage: { ...output.blindedMessage, id },
    }));
    expect(() => assertUniformMintOutputKeysets({ keep, send: [] }, bearer)).toThrow(
      ProofValidationError,
    );
  });
});
