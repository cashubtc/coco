import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { legacyMintPlan, v3Proofs } from '../../../adapter-tests/src/fixtures/v3.ts';
import { IndexedDbRepositories } from '../index.ts';

// Freeze the previous store definitions so the test upgrades a real v36 database.
const version36Stores = {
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
  coco_cashu_keypairs: '&publicKey, createdAt, derivationIndex, [purpose+derivationIndex]',
  coco_cashu_keypair_derivation_allocations: '&purpose',
  coco_cashu_send_operations: '&id, state, mintUrl, createdAt',
  coco_cashu_melt_operations: '&id, state, mintUrl, createdAt, [mintUrl+quoteId]',
  coco_cashu_receive_operations: '&id, state, mintUrl, createdAt',
  coco_cashu_auth_sessions: '&mintUrl',
  coco_cashu_mint_operations:
    '&id, state, mintUrl, createdAt, [mintUrl+quoteId], [mintUrl+method+quoteId]',
  coco_cashu_payment_request_receive_operations: '&id, state, requestId',
  coco_cashu_payment_request_receive_attempts:
    '&id, requestOperationId, requestId, state, &[requestOperationId+payloadHash], [requestId+payloadHash], &transportMessageId, &receiveOperationId',
  coco_cashu_mint_swap_operations:
    '&id, state, revision, nextAttemptAt, createdAt, &[sourceQuoteMintUrl+sourceQuoteMethod+sourceQuoteId], &[destinationQuoteMintUrl+destinationQuoteMethod+destinationQuoteId], &sourceOperationId, &destinationOperationId, [state+revision], [state+nextAttemptAt+createdAt+id]',
  coco_cashu_batch_mint_operations: '&id, state, createdAt',
  coco_cashu_batch_mint_members:
    '&[operationId+ordinal], &[operationId+mintUrl+quoteId], operationId, [mintUrl+quoteId]',
};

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
