import { describe, expect, it, mock } from 'bun:test';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { mnemonicToSeedSync, type Proof } from '@cashu/cashu-ts';
import { KeypairDerivation } from '../../keypairs/KeypairDerivation.ts';
import { KeypairP2pkSigner } from '../../keypairs/P2pkSigner.ts';
import { findP2pkKeyPair } from '../../keypairs/P2pkKeyLookup.ts';
import { MemoryKeyRingRepository } from '../../repositories/memory/MemoryKeyRingRepository.ts';
import {
  ODD_Y_CANONICAL_PUBLIC_KEY,
  ODD_Y_LEGACY_PUBLIC_KEY,
  ODD_Y_SECRET_KEY,
} from '../fixtures/P2pkKeys.ts';

describe('shared keypair capabilities', () => {
  it('prepares derivation once and reuses it synchronously without loading the seed again', async () => {
    let reads = 0;
    const derivation = new KeypairDerivation(async () => {
      reads++;
      return new Uint8Array(64);
    });
    const input = await derivation.prepare('p2pk');
    const first = input.derive(0);
    expect(input.derive(0)).toEqual(first);
    expect(input.derive(1).publicKeyHex).not.toBe(first.publicKeyHex);
    expect(reads).toBe(1);
  });

  it('derives the published NUT-20 mint quote public keys', async () => {
    // cashubtc/nuts@91c7cde16c5dbd16b5aff9251be5b5924f8838c3 tests/20-test.md
    const mnemonic =
      'half depart obvious quality work element tank gorilla view sugar picture humble';
    const expected = [
      '03062837166e56114b59a4d1fd3a5a812bf7aadc1dde758428cf943d80acd41539',
      '02b47d9d41725f5ce6f08c874835cef25376cb1e95f6cb073fef52ca8fd986cf15',
      '029acbd3a46fd75bc05ba0226d0b4d909b2fb6e96c80544a094a1a3567737e44d3',
      '0373e4a42fbe0a4e18aadb57cf500b655f2446b4071ee579121d2ed8905bcc49c2',
      '02b8709bfce17c10f1864f5218844533ae60930d52089669b317d8b5f474eec071',
    ];
    const derivation = new KeypairDerivation(async () => mnemonicToSeedSync(mnemonic));
    const { derive } = await derivation.prepare('nut20_mint_quote');
    expect(expected.map((_, index) => derive(index).publicKeyHex)).toEqual(expected);
  });

  it('signs through a read-only interface and never creates a missing key', async () => {
    const secretKey = new Uint8Array(32).fill(1);
    const publicKeyHex = '02' + bytesToHex(schnorr.getPublicKey(secretKey));
    const lookups: string[] = [];
    const signer = new KeypairP2pkSigner({
      async getPersistedKeyPair(publicKey, purpose) {
        lookups.push(publicKey);
        expect(purpose).toBe('p2pk');
        return publicKey === publicKeyHex ? { secretKey, publicKeyHex, purpose } : null;
      },
    });
    const proof = { secret: 'proof-secret' } as Proof;
    const signed = await signer.signProof(proof, publicKeyHex);
    if (typeof signed.witness !== 'string') throw new Error('Expected a serialized witness');
    const witness = JSON.parse(signed.witness) as { signatures: string[] };
    expect(
      schnorr.verify(
        hexToBytes(witness.signatures[0]!),
        sha256(new TextEncoder().encode(proof.secret)),
        schnorr.getPublicKey(secretKey),
      ),
    ).toBe(true);
    expect(proof.witness).toBeUndefined();
    await expect(signer.signProof(proof, 'missing')).rejects.toThrow('Key pair not found');
    expect(lookups).toEqual([publicKeyHex, 'missing']);
  });
});

describe('P2PK alias lookup and signing', () => {
  it.each([
    [ODD_Y_CANONICAL_PUBLIC_KEY, ODD_Y_LEGACY_PUBLIC_KEY],
    [ODD_Y_LEGACY_PUBLIC_KEY, ODD_Y_CANONICAL_PUBLIC_KEY],
  ])('signs using stored %s through alias %s with two reads', async (storedKey, alias) => {
    const repository = new MemoryKeyRingRepository();
    await repository.setPersistedKeyPair({
      publicKeyHex: storedKey,
      secretKey: ODD_Y_SECRET_KEY,
      purpose: 'p2pk',
    });
    const getPersistedKeyPair = mock(repository.getPersistedKeyPair.bind(repository));
    const signer = new KeypairP2pkSigner({ getPersistedKeyPair });
    const proof = { secret: 'proof-secret' } as Proof;
    const signed = await signer.signProof(proof, alias);
    const witness = JSON.parse(signed.witness as string) as { signatures: string[] };

    expect(
      schnorr.verify(
        hexToBytes(witness.signatures[0]!),
        sha256(new TextEncoder().encode(proof.secret)),
        hexToBytes(alias.slice(2)),
      ),
    ).toBe(true);
    expect(getPersistedKeyPair).toHaveBeenCalledTimes(2);
    expect(getPersistedKeyPair).toHaveBeenNthCalledWith(1, alias, 'p2pk');
    expect(getPersistedKeyPair).toHaveBeenNthCalledWith(2, storedKey, 'p2pk');
    expect(proof.witness).toBeUndefined();
  });

  it('does not treat the opposite parity of an even-Y key as a legacy alias', async () => {
    const repository = new MemoryKeyRingRepository();
    const evenSecret = Uint8Array.from([...new Uint8Array(31), 1]);
    const publicKeyHex = bytesToHex(secp256k1.getPublicKey(evenSecret, true));
    expect(publicKeyHex.startsWith('02')).toBe(true);
    await repository.setPersistedKeyPair({ publicKeyHex, secretKey: evenSecret, purpose: 'p2pk' });

    expect(await findP2pkKeyPair(repository, '03' + publicKeyHex.slice(2))).toBeNull();
  });

  it('keeps mint quote keys out of both direct and alias signing', async () => {
    const repository = new MemoryKeyRingRepository();
    await repository.setPersistedKeyPair({
      publicKeyHex: ODD_Y_CANONICAL_PUBLIC_KEY,
      secretKey: ODD_Y_SECRET_KEY,
      purpose: 'nut20_mint_quote',
    });
    const signer = new KeypairP2pkSigner(repository);
    for (const publicKey of [ODD_Y_CANONICAL_PUBLIC_KEY, ODD_Y_LEGACY_PUBLIC_KEY]) {
      expect(await findP2pkKeyPair(repository, publicKey)).toBeNull();
      await expect(
        signer.signProof({ secret: 'proof-secret' } as Proof, publicKey),
      ).rejects.toThrow('Key pair not found');
    }
  });

  it('bounds absent-key lookups and does not derive from unrelated stored secrets', async () => {
    const repository = new MemoryKeyRingRepository();
    await repository.setPersistedKeyPair({
      publicKeyHex: ODD_Y_CANONICAL_PUBLIC_KEY,
      secretKey: new Uint8Array(32),
      purpose: 'p2pk',
    });
    const getPersistedKeyPair = mock(repository.getPersistedKeyPair.bind(repository));
    expect(await findP2pkKeyPair({ getPersistedKeyPair }, '02' + '11'.repeat(32))).toBeNull();
    expect(getPersistedKeyPair).toHaveBeenCalledTimes(2);
    getPersistedKeyPair.mockClear();
    expect(await findP2pkKeyPair({ getPersistedKeyPair }, 'missing')).toBeNull();
    expect(getPersistedKeyPair).toHaveBeenCalledTimes(1);
  });
});
