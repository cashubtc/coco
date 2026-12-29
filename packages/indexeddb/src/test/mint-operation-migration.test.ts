import { Amount } from '@cashu/cashu-ts';
import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { v2MintWallet } from '../../../adapter-tests/src/fixtures/v2MintWallet.ts';
import { legacyMintPlan } from '../../../adapter-tests/src/fixtures/v3.ts';
import { IndexedDbRepositories } from '../index.ts';
import { version36Stores } from './version36Stores.ts';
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
    const rows = await repositories.db.table('coco_cashu_mint_operations').toArray();
    await wallet.check(rows, repositories, expect);
  } finally {
    repositories.db.close();
    await Dexie.delete(name);
  }
});

it('upgrades v37 Mint Operations to v38 without inventing a starting issuance position', async () => {
  const name = `mint-operation-migration-${crypto.randomUUID()}`;
  const legacy = new Dexie(name);
  legacy.version(37).stores(version36Stores);
  const repositories = new IndexedDbRepositories({ name });
  const upgraded = new IndexedDbRepositories({ name });
  const reopened = new Dexie(name);
  const old = {
    id: 'existing',
    mintUrl: 'https://mint.test',
    quoteId: 'old-quote',
    state: 'executing',
    createdAt: 1,
    updatedAt: 1,
    method: 'onchain',
    methodDataJson: '{}',
    amount: '8',
    unit: 'sat',
    request: 'existing-request',
    outputDataJson: JSON.stringify(legacyMintPlan),
  };
  const store = 'coco_cashu_mint_operations';
  try {
    await legacy.open();
    await legacy.table(store).add(old);
    legacy.close();

    await repositories.init();
    const operations = repositories.mintOperationRepository;
    const existing = await operations.getById(old.id);
    if (existing?.state !== 'executing') throw new Error('Expected executing Mint Operation');
    expect(existing).not.toHaveProperty('startingAmountIssued');
    expect(existing.outputData).toEqual(legacyMintPlan);
    await operations.create({ ...existing, id: 'zero', startingAmountIssued: Amount.zero() });
    await operations.create({ ...existing, id: 'absent' });
    repositories.db.close();

    await reopened.open();
    expect(reopened.verno).toBe(38);
    const table = reopened.table(store);
    expect(await table.get(old.id)).toEqual(old);
    expect((await table.get('zero')).startingAmountIssued).toBe('0');
    expect((await table.get('absent')).startingAmountIssued).toBeNull();
    await table.put({ ...old, id: 'numeric-zero', startingAmountIssued: 0 });
    reopened.close();

    await upgraded.init();
    expect(await upgraded.mintOperationRepository.getById('absent')).not.toHaveProperty(
      'startingAmountIssued',
    );
    for (const id of ['zero', 'numeric-zero']) {
      const row = await upgraded.mintOperationRepository.getById(id);
      expect(row?.state === 'executing' && row.startingAmountIssued?.isZero()).toBe(true);
    }
  } finally {
    reopened.close();
    upgraded.db.close();
    repositories.db.close();
    legacy.close();
    await Dexie.delete(name);
  }
});
