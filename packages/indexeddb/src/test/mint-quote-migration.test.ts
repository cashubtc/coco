import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { IndexedDbRepositories } from '../index.ts';
import { version36Stores } from './version36Stores.ts';

it('upgrades v37 Mint Quotes to v38 without rewriting old rows and retains new tokens on reopen', async () => {
  const name = `mint-quote-migration-${crypto.randomUUID()}`;
  const legacy = new Dexie(name);
  legacy.version(37).stores(version36Stores);
  const repositories = new IndexedDbRepositories({ name });
  const reopened = new IndexedDbRepositories({ name });
  const old = {
    mintUrl: 'https://mint.test',
    method: 'onchain',
    quoteId: 'deposit',
    state: null,
    request: 'bc1qdeposit',
    amount: null,
    unit: 'sat',
    expiry: null,
    pubkey: '02'.padEnd(66, '1'),
    quoteDataJson: '{}',
    amountPaid: '21',
    amountIssued: '8',
    remoteUpdatedAt: null,
    reusable: 1,
    createdAt: 1,
    updatedAt: 2,
  };
  const table = 'coco_cashu_canonical_mint_quotes';
  try {
    await legacy.open();
    await legacy.table(table).add(old);
    legacy.close();

    await repositories.init();
    expect(repositories.db.verno).toBe(38);
    expect(await repositories.db.table(table).get([old.mintUrl, old.method, old.quoteId])).toEqual(
      old,
    );
    const quote = await repositories.mintQuoteRepository.getMintQuoteById(old);
    if (!quote) throw new Error('Expected the migrated quote');
    expect(quote).not.toHaveProperty('staleAccountingToken');
    await repositories.mintQuoteRepository.upsertMintQuote({
      ...quote,
      staleAccountingToken: 'batch:op',
    });
    repositories.db.close();

    await reopened.init();
    expect((await reopened.mintQuoteRepository.getMintQuoteById(old))?.staleAccountingToken).toBe(
      'batch:op',
    );
  } finally {
    reopened.db.close();
    repositories.db.close();
    legacy.close();
    await Dexie.delete(name);
  }
});
