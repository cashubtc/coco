import { CTSError, HttpResponseError, NetworkError } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it } from 'bun:test';
import { MintQuoteValidationError, ProofValidationError } from '../../models/Error.ts';
import {
  createBatchMintHarness,
  foreignKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';

// Exercise quotes.mint.create against a mint that can omit NUT-20 or violate the response contract.
describe('BOLT11 quote locking', () => {
  let mint: FakeBatchMint;
  let h: BatchMintHarness;
  const purpose = 'nut20_mint_quote';

  async function setup(nut20 = true) {
    mint = new FakeBatchMint();
    mint.nut20 = nut20;
    mint.install();
    h = await createBatchMintHarness({ mint });
  }

  afterEach(async () => {
    await h?.dispose();
    mint.uninstall();
  });

  function create(locked?: boolean) {
    return h.coco.quotes.mint.create({
      mintUrl: mint.mintUrl,
      method: 'bolt11',
      amount: 8,
      ...(locked === undefined ? {} : { locked }),
    });
  }

  const requests = () => mint.requests.filter(({ path }) => path === '/v1/mint/quote/bolt11');

  for (const [nut20, locked, expected] of [
    [true, undefined, true],
    [true, true, true],
    [true, false, false],
    [false, undefined, false],
    [false, false, false],
  ] as const) {
    const request = expected ? 'a locked' : 'an unlocked';
    it(`requests ${request} quote with NUT-20=${nut20} and locked=${locked ?? 'omitted'}`, async () => {
      await setup(nut20);
      const quote = await create(locked);
      expect(requests()).toHaveLength(1);
      expect(requests()[0]!.body).toEqual({
        amount: 8,
        unit: 'sat',
        ...(expected ? { pubkey: quote.pubkey } : {}),
      });
      expect(Boolean(quote.pubkey)).toBe(expected);
      expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBe(
        expected ? 0 : null,
      );
      if (expected) {
        expect(
          await h.repo.keyRingRepository.getPersistedKeyPair(quote.pubkey!, purpose),
        ).toMatchObject({
          derivationIndex: 0,
          publicKeyHex: quote.pubkey,
        });
      }
    });
  }

  it('rejects required locking before allocation or a quote request on a legacy mint', async () => {
    await setup(false);
    await expect(create(true)).rejects.toBeInstanceOf(ProofValidationError);
    expect(requests()).toHaveLength(0);
    expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBeNull();
  });

  it('accepts an empty key as an unlocked response', async () => {
    await setup();
    mint.createQuoteResponse = (quote) => Response.json({ ...quote, pubkey: '' });
    const quote = await create(false);
    expect(quote.pubkey).toBeFalsy();
    expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBeNull();
  });

  it.each([
    ['a missing key', undefined, undefined, CTSError],
    ['a foreign key', true, foreignKey.publicKeyHex, CTSError],
    [
      'an unexpected key on an unlocked quote',
      false,
      foreignKey.publicKeyHex,
      MintQuoteValidationError,
    ],
  ] as const)(
    'rejects %s without storing or retrying the quote',
    async (_, locked, pubkey, expectedError) => {
      await setup();
      mint.createQuoteResponse = (quote) => Response.json({ ...quote, pubkey });
      await expect(create(locked)).rejects.toBeInstanceOf(expectedError);
      expect(requests()).toHaveLength(1);
      expect(await h.coco.quotes.mint.listPending()).toEqual([]);
    },
  );

  it('requires an exact key echo even when cashu-ts accepts a case change', async () => {
    await setup();
    mint.createQuoteResponse = (quote) =>
      Response.json({ ...quote, pubkey: String(quote.pubkey).toUpperCase() });
    await expect(create()).rejects.toBeInstanceOf(MintQuoteValidationError);
    expect(await h.coco.quotes.mint.listPending()).toEqual([]);
  });

  it.each(['network', 'mint'] as const)(
    'propagates a %s failure without retrying unlocked or reclaiming the key',
    async (failure) => {
      await setup();
      let persistedAtRequest: string | undefined;
      mint.createQuoteResponse = async ({ pubkey }) => {
        const key = await h.repo.keyRingRepository.getPersistedKeyPair(String(pubkey), purpose);
        persistedAtRequest = key?.publicKeyHex;
        if (failure === 'network') throw new TypeError('connection reset');
        return Response.json({ detail: 'Mint rejected locked quote' }, { status: 403 });
      };
      await expect(create()).rejects.toBeInstanceOf(
        failure === 'network' ? NetworkError : HttpResponseError,
      );
      expect(requests()).toHaveLength(1);
      const { pubkey } = requests()[0]!.body as { pubkey: string };
      expect(persistedAtRequest).toBe(pubkey);
      expect(await h.repo.keyRingRepository.getPersistedKeyPair(pubkey, purpose)).toMatchObject({
        derivationIndex: 0,
      });
      mint.createQuoteResponse = undefined;
      expect((await create()).pubkey).not.toBe(pubkey);
    },
  );
});
