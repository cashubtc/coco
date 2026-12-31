import Dexie from 'dexie';
import { expect, it } from 'vitest';
import {
  overlappingMintRequests,
  v2MintWallet,
} from '../../../adapter-tests/src/fixtures/v2MintWallet.ts';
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

it('upgrades Dexie 32 and preserves uncontested requests and archives overlaps across a second open', async () => {
  const name = `mint-operation-upgrade-${crypto.randomUUID()}`;
  try {
    const wallet = await seedV2MintWallet(name);
    for (let i = 0; i < 2; i++) {
      const repositories = new IndexedDbRepositories({ name });
      try {
        await repositories.init();
        expect(await repositories.db.table('coco_cashu_mint_quotes').toArray()).toEqual(
          wallet.tables.coco_cashu_mint_quotes,
        );
        await wallet.checkUpgrade(repositories, expect);
      } finally {
        repositories.db.close();
      }
    }
  } finally {
    await Dexie.delete(name);
  }
});

it('leaves both original operations in Dexie 32 if the second output set cannot be archived', async () => {
  const name = `mint-operation-rollback-${crypto.randomUUID()}`;
  const legacy = new Dexie(name);
  const repo = new IndexedDbRepositories({ name });
  try {
    await seedV2MintWallet(name);
    await legacy.open();
    await legacy.table('coco_cashu_mint_operations').update('sibling-b', { outputDataJson: null });
    legacy.close();
    await repo.init();
    await expect(repo.db.open()).rejects.toThrow('Missing archived Mint Operation outputs');
    await legacy.open();
    expect(legacy.verno).toBe(32);
    expect(legacy.tables.map((table) => table.name)).not.toContain('coco_cashu_mint_restore');
    const requests = await legacy
      .table('coco_cashu_mint_operations')
      .bulkGet(['sibling-a', 'sibling-b']);
    expect(requests.map((request) => request?.state)).toEqual(['pending', 'pending']);
  } finally {
    legacy.close();
    repo.db.close();
    await Dexie.delete(name);
  }
});

it('upgrades Dexie 37 by archiving whole conflicting batches', async () => {
  const name = `mint-operation-overlap-${crypto.randomUUID()}`;
  const legacy = new Dexie(name);
  legacy.version(37).stores({
    ...version32Stores,
    coco_cashu_keypairs: '&publicKey, createdAt, derivationIndex, [purpose+derivationIndex]',
    coco_cashu_keypair_derivation_allocations: '&purpose',
    coco_cashu_mint_swap_operations:
      '&id, state, revision, nextAttemptAt, createdAt, &[sourceQuoteMintUrl+sourceQuoteMethod+sourceQuoteId], &[destinationQuoteMintUrl+destinationQuoteMethod+destinationQuoteId], &sourceOperationId, &destinationOperationId, [state+revision], [state+nextAttemptAt+createdAt+id]',
    coco_cashu_batch_mint_operations: '&id, state, createdAt',
    coco_cashu_batch_mint_members:
      '&[operationId+ordinal], &[operationId+mintUrl+quoteId], operationId, [mintUrl+quoteId]',
  });
  const repo = new IndexedDbRepositories({ name });
  try {
    const wallet = overlappingMintRequests();
    await legacy.open();
    for (const [table, rows] of Object.entries(wallet.tables))
      await legacy.table(table).bulkAdd(rows);
    legacy.close();
    await repo.init();
    await wallet.check(repo, expect);
  } finally {
    legacy.close();
    repo.db.close();
    await Dexie.delete(name);
  }
});
