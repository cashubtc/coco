import { Amount } from '@cashu/cashu-ts';
import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { legacyMintPlan } from '../../../adapter-tests/src/fixtures/v3.ts';
import { IndexedDbRepositories } from '../index.ts';
import { version36Stores } from './version36Stores.ts';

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
