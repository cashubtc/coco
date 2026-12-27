import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { legacyMintPlan, v3Proofs } from '../../../adapter-tests/src/fixtures/v3.ts';
import { IndexedDbRepositories } from '../index.ts';
import { version36Stores } from './version36Stores.ts';

it('upgrades v36 proofs without inventing spending data or changing ownership', async () => {
  const name = `proof-migration-${crypto.randomUUID()}`;
  const legacy = new Dexie(name);
  legacy.version(36).stores(version36Stores);
  const repositories = new IndexedDbRepositories({ name });
  const reopened = new Dexie(name);
  const { script } = v3Proofs();
  const { mintUrl } = script;
  const old = {
    mintUrl,
    id: '0011223344556677',
    unit: 'sat',
    secret: 'legacy',
    C: 'C',
    amount: '8',
    state: 'inflight',
    usedByOperationId: 'send',
    createdByOperationId: 'mint',
    createdAt: 1,
  };
  try {
    await legacy.open();
    await legacy.table('coco_cashu_proofs').add(old);
    await legacy.table('coco_cashu_mint_operations').add({
      id: 'pending-mint',
      mintUrl,
      quoteId: 'old-quote',
      state: 'pending',
      createdAt: 1,
      updatedAt: 1,
      method: 'bolt11',
      methodDataJson: '{}',
      amount: '8',
      unit: 'sat',
      request: 'lnbc',
      outputDataJson: JSON.stringify(legacyMintPlan),
    });
    legacy.close();

    await repositories.init();
    const proofs = repositories.proofRepository;
    const existing = await proofs.getProofBySecret(mintUrl, old.secret);
    expect(existing).toMatchObject({
      state: 'inflight',
      usedByOperationId: 'send',
      createdByOperationId: 'mint',
    });
    expect(existing).not.toHaveProperty('spend_info');
    expect(await repositories.mintOperationRepository.getById('pending-mint')).toMatchObject({
      state: 'pending',
      outputData: legacyMintPlan,
    });
    await proofs.saveProofs(mintUrl, [script]);
    expect(await proofs.getProofBySecret(mintUrl, script.secret)).toEqual(script);
    repositories.db.close();

    await reopened.open();
    expect(reopened.verno).toBe(repositories.db.verno);
    const table = reopened.table('coco_cashu_proofs');
    expect(await table.get([mintUrl, old.secret])).toEqual(old);
    expect(JSON.parse((await table.get([mintUrl, script.secret])).spendInfoJson)).toEqual(
      script.spend_info,
    );
  } finally {
    reopened.close();
    repositories.db.close();
    legacy.close();
    await Dexie.delete(name);
  }
});
