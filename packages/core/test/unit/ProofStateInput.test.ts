import { CTSError } from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import { v3Id, v3Proofs } from '../../../adapter-tests/src/fixtures/v3.ts';
import { ProofValidationError } from '../../models/Error.ts';
import { computeYHex, computeYHexForProofs } from '../../utils.ts';
import { testLegacyMintKeysetId, testMintKeysetId } from '../fixtures/MintMetadata.ts';

describe('Proof-state identifiers', () => {
  const { secret } = v3Proofs().bearer;
  const legacyY = '02fec24d38c694837e53c218cf646e87d4e24ea2544df4dcaacd898b7062c9e008';
  const v3Y =
    '90f53b3088936b80ecfcc065a0746c5c1843ffd4527dbe3b9aba5a6109aed338ddc0f109511e9dfd37342aa99dd816d8';

  it('uses the keyset of each proof even when the secret is identical', () => {
    const ids = [
      testLegacyMintKeysetId(),
      v3Id,
      testMintKeysetId(),
      v3Id.slice(0, 16),
      'aBcd+fGh/jKl',
      '02a1b2c3d4e5',
      'keyset-id',
    ];
    const proofs = ids.map((id) => ({ id, secret }));
    const expected = [legacyY, v3Y, legacyY, v3Y, legacyY, legacyY, legacyY];
    expect(computeYHex(v3Proofs().bearer)).toBe(v3Y);
    expect(computeYHexForProofs(proofs)).toEqual(expected);
    expect(computeYHexForProofs(proofs.reverse())).toEqual(expected.reverse());
    expect(computeYHexForProofs([])).toEqual([]);
  });

  it.each([
    { id: '', secret },
    { id: v3Id, secret: '' },
    { id: '02', secret },
    { id: v3Id.slice(0, 64), secret },
    { id: v3Id.slice(0, 15), secret },
    { id: v3Id + '00', secret },
  ])('rejects invalid proof-state input %o', (proof) => {
    expect(() => computeYHex(proof)).toThrow(ProofValidationError);
  });

  it.each([
    { id: '03' + v3Id.slice(2), secret },
    { id: v3Id, secret: '\ud800' },
  ])('preserves cashu-ts validation failures for %o', (proof) => {
    expect(() => computeYHex(proof)).toThrow(ProofValidationError);
    expect(() => computeYHex(proof)).toThrow(
      expect.objectContaining({ cause: expect.any(CTSError) }),
    );
  });
});
