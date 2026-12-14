import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { IndexedDbRepositories } from '../index.ts';

// The stores shipped by @cashu/coco-indexeddb 1.0.1.
const version17Stores = {
  coco_cashu_mints: '&mintUrl, name, updatedAt, trusted',
  coco_cashu_keysets: '&[mintUrl+id], mintUrl, id, updatedAt, unit',
  coco_cashu_counters: '&[mintUrl+keysetId]',
  coco_cashu_proofs:
    '&[mintUrl+secret], [mintUrl+state], [mintUrl+id+state], state, mintUrl, id, usedByOperationId, createdByOperationId',
  coco_cashu_mint_quotes: '&[mintUrl+quote], state, mintUrl',
  coco_cashu_melt_quotes: '&[mintUrl+quote], state, mintUrl',
  coco_cashu_history:
    '++id, mintUrl, type, createdAt, [mintUrl+quoteId+type], [mintUrl+operationId]',
  coco_cashu_keypairs: '&publicKey, createdAt, derivationIndex',
  coco_cashu_send_operations: '&id, state, mintUrl',
  coco_cashu_melt_operations: '&id, state, mintUrl, [mintUrl+quoteId]',
  coco_cashu_receive_operations: '&id, state, mintUrl',
  coco_cashu_auth_sessions: '&mintUrl',
  coco_cashu_mint_operations: '&id, state, mintUrl, [mintUrl+quoteId]',
};

it.each(['empty', 'populated'])('upgrades version-17 wallets (%s)', async (contents: string) => {
  const name = `melt-quote-migration-${crypto.randomUUID()}`;
  const mintUrl = 'https://mint.test';
  const legacy = new Dexie(name);
  legacy.version(17).stores(version17Stores);
  const repositories = new IndexedDbRepositories({ name });
  const reopened = new Dexie(name);

  try {
    await legacy.open();
    if (contents === 'populated') {
      const quote = {
        mintUrl,
        quote: 'standalone',
        request: 'standalone-invoice',
        state: 'UNPAID',
        amount: 21,
        unit: 'sat',
        expiry: 1800,
        fee_reserve: 2,
      };
      await legacy.table('coco_cashu_melt_quotes').bulkAdd([quote, { ...quote, quote: 'linked' }]);
      await legacy.table('coco_cashu_melt_operations').add({
        id: 'melt-op',
        mintUrl,
        method: 'bolt11',
        methodDataJson: JSON.stringify({ invoice: 'linked-invoice' }),
        quoteId: 'linked',
        state: 'finalized',
        amount: 21,
        fee_reserve: 2,
        swap_fee: 0,
        inputAmount: 23,
        unit: 'sat',
        finalizedDataJson: JSON.stringify({ preimage: 'payment-preimage' }),
        createdAt: 100,
        updatedAt: 200,
      });
    }
    legacy.close();

    await repositories.init();
    const quotes = repositories.meltQuoteRepository;
    const pending = await quotes.getPendingMeltQuotes();
    if (contents === 'empty') {
      expect(pending).toEqual([]);
      return;
    }
    expect(pending.map((quote) => quote.quoteId)).toEqual(['standalone']);
    const standalone = await quotes.getMeltQuoteById({ mintUrl, quoteId: 'standalone' });
    expect(standalone).toMatchObject({
      mintUrl,
      method: 'bolt11',
      request: 'standalone-invoice',
      expiry: 1800,
      lastObservedRemoteState: 'UNPAID',
    });
    expect(standalone?.amount.toString()).toBe('21');
    expect(await quotes.getMeltQuote(mintUrl, 'bolt11', 'linked')).toMatchObject({
      state: 'PAID',
      request: 'linked-invoice',
      expiry: 1800,
      payment_preimage: 'payment-preimage',
      lastObservedRemoteStateAt: 200_000,
    });
    repositories.db.close();

    // Inspect the persisted layout using the table and key that 2.0.0 reads.
    await reopened.open();
    expect(reopened.verno).toBe(repositories.db.verno);
    expect(
      await reopened.table('coco_cashu_melt_quotes').get([mintUrl, 'bolt11', 'standalone']),
    ).toMatchObject({ quote: 'standalone', amount: '21', fee_reserve: '2' });
  } finally {
    reopened.close();
    legacy.close();
    repositories.db.close();
    await Dexie.delete(name);
  }
});
