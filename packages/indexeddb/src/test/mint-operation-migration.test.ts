import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { v2MintWallet } from '../../../adapter-tests/src/fixtures/v2MintWallet.ts';
import { IndexedDbRepositories } from '../index.ts';

// Freeze the complete set of stores shipped in v2.0.1.
const version32Stores = {
  coco_cashu_mints: '&mintUrl, name, updatedAt, trusted',
  coco_cashu_keysets: '&[mintUrl+id], mintUrl, id, updatedAt, unit',
  coco_cashu_counters: '&[mintUrl+keysetId]',
  coco_cashu_proofs:
    '&[mintUrl+secret], [mintUrl+state], [mintUrl+unit+state], [mintUrl+id+state], [mintUrl+id+unit+state], [mintUrl+unit+id+state], [unit+state], state, mintUrl, unit, id, usedByOperationId, createdByOperationId',
  coco_cashu_mint_quotes: '&[mintUrl+quote], state, mintUrl',
  coco_cashu_canonical_mint_quotes:
    '&[mintUrl+method+quoteId], &[mintUrl+quoteId], state, mintUrl, method',
  coco_cashu_melt_quotes: '&[mintUrl+method+quoteId], &[mintUrl+quoteId], state, mintUrl, method',
  coco_cashu_history:
    '++id, mintUrl, type, createdAt, [mintUrl+quoteId+type], [mintUrl+operationId]',
  coco_cashu_keypairs: '&publicKey, createdAt, derivationIndex',
  coco_cashu_send_operations: '&id, state, mintUrl, createdAt',
  coco_cashu_melt_operations: '&id, state, mintUrl, createdAt, [mintUrl+quoteId]',
  coco_cashu_receive_operations: '&id, state, mintUrl, createdAt',
  coco_cashu_auth_sessions: '&mintUrl',
  coco_cashu_mint_operations:
    '&id, state, mintUrl, createdAt, [mintUrl+quoteId], [mintUrl+method+quoteId]',
  coco_cashu_payment_request_receive_operations: '&id, state, requestId',
  coco_cashu_payment_request_receive_attempts:
    '&id, requestOperationId, requestId, state, &[requestOperationId+payloadHash], [requestId+payloadHash], &transportMessageId, &receiveOperationId',
};

async function seedV2MintWallet(name: string) {
  const legacy = new Dexie(name);
  legacy.version(32).stores(version32Stores);
  const wallet = v2MintWallet();
  try {
    await legacy.open();
    for (const [table, rows] of Object.entries(wallet.tables)) {
      await legacy.table(table).bulkAdd(rows);
    }
    return wallet;
  } finally {
    legacy.close();
  }
}

it('reopens the v2.0.1 Mint Operation fixture at Dexie version 32', async () => {
  const name = `mint-operation-migration-${crypto.randomUUID()}`;
  const repositories = new IndexedDbRepositories({ name });
  try {
    const wallet = await seedV2MintWallet(name);
    // Open the existing stores without registering the current schema or running upgrades.
    await repositories.db.open();
    expect(repositories.db.verno).toBe(32);
    expect(await repositories.db.table('coco_cashu_proofs').toArray()).toEqual(
      wallet.tables.coco_cashu_proofs,
    );
    expect(await repositories.db.table('coco_cashu_mint_quotes').toArray()).toEqual(
      wallet.tables.coco_cashu_mint_quotes,
    );
    const rows = await repositories.db.table('coco_cashu_mint_operations').toArray();
    await wallet.check(rows, repositories, expect);
  } finally {
    repositories.db.close();
    await Dexie.delete(name);
  }
});
