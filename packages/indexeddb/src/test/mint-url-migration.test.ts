import { Amount, PaymentRequest } from '@cashu/cashu-ts';
import Dexie from 'dexie';
import { expect, it } from 'vitest';
import { IndexedDbRepositories } from '../index.ts';

const mintUrl = 'https://mint.test/a//B';
const legacyUrl = mintUrl + '///';

async function withLegacyWallet(
  test: (legacy: Dexie, repositories: IndexedDbRepositories) => Promise<void>,
) {
  const name = `mint-url-migration-${crypto.randomUUID()}`;
  const legacy = new Dexie(name);
  legacy.version(36).stores({
    coco_cashu_mints: '&mintUrl, name, updatedAt, trusted',
    coco_cashu_counters: '&[mintUrl+keysetId]',
    coco_cashu_canonical_mint_quotes:
      '&[mintUrl+method+quoteId], &[mintUrl+quoteId], state, mintUrl, method',
    coco_cashu_batch_mint_members:
      '&[operationId+ordinal], &[operationId+mintUrl+quoteId], operationId, [mintUrl+quoteId]',
    coco_cashu_auth_sessions: '&mintUrl',
    coco_cashu_payment_request_receive_operations: '&id, state, requestId',
    coco_cashu_payment_request_receive_attempts:
      '&id, requestOperationId, requestId, state, &[requestOperationId+payloadHash], [requestId+payloadHash], &transportMessageId, &receiveOperationId',
    coco_cashu_receive_operations: '&id, state, mintUrl, createdAt',
  });
  const repositories = new IndexedDbRepositories({ name });
  try {
    await legacy.open();
    await legacy.table('coco_cashu_mints').add({ mintUrl: legacyUrl, trusted: false });
    await repositories.init();
    await test(legacy, repositories);
  } finally {
    legacy.close();
    repositories.db.close();
    await Dexie.delete(name);
  }
}

it('canonicalizes mint URLs in primary keys, compound keys and secondary indexes', async () => {
  await withLegacyWallet(async (legacy, { db }) => {
    await legacy.table('coco_cashu_auth_sessions').add({ mintUrl: legacyUrl, expiresAt: 123 });
    await legacy
      .table('coco_cashu_canonical_mint_quotes')
      .add({ mintUrl: mintUrl + '/', method: 'bolt11', quoteId: 'q' });
    await legacy
      .table('coco_cashu_batch_mint_members')
      .add({ operationId: 'batch', ordinal: 1, mintUrl: legacyUrl, quoteId: 'q' });
    legacy.close();
    await db.open();
    expect(await db.table('coco_cashu_mints').toArray()).toEqual([{ mintUrl, trusted: false }]);
    expect(await db.table('coco_cashu_auth_sessions').get(mintUrl)).toMatchObject({
      expiresAt: 123,
    });
    expect(
      await db.table('coco_cashu_canonical_mint_quotes').get([mintUrl, 'bolt11', 'q']),
    ).toMatchObject({ mintUrl });
    expect(
      await db
        .table('coco_cashu_batch_mint_members')
        .where('[mintUrl+quoteId]')
        .equals([mintUrl, 'q'])
        .first(),
    ).toMatchObject({ operationId: 'batch', ordinal: 1 });
  });
});

it('canonicalizes mint URLs in requests, proof metadata and the payload hash index', async () => {
  await withLegacyWallet(async (legacy, { db }) => {
    const mint = 'https://mint.test';
    const old = mint + '//';
    const proofs = [{ id: 'key', secret: 'test', amount: '12', C: 'C', mintUrl: old }];
    const encodedRequest = new PaymentRequest({
      id: 'request',
      unit: 'sat',
      amount: Amount.from(12),
      mints: [old],
    }).toEncodedCreqB();
    await legacy.table('coco_cashu_payment_request_receive_operations').add({
      id: 'op',
      mintsJson: JSON.stringify([old]),
      encodedRequest,
    });
    const oldHash = 'a9335a4b109b33c7205d6924c985f1488d0ec9bf741494b77bf00efbc1a5c084';
    const newHash = '9546e4e889393f6036d5e8dade88ba709270a570063a47a47b0f1fb75d72115d';
    await legacy.table('coco_cashu_payment_request_receive_attempts').add({
      id: 'attempt',
      requestOperationId: 'op',
      requestId: 'request',
      mintUrl: old,
      payloadHash: oldHash,
      payloadJson: JSON.stringify({ id: 'request', mint: old, unit: 'sat', proofs }),
    });
    await legacy.table('coco_cashu_receive_operations').add({
      id: 'receive',
      mintUrl: mint,
      inputProofsJson: JSON.stringify(proofs),
    });
    legacy.close();
    await db.open();
    const operation = await db.table('coco_cashu_payment_request_receive_operations').get('op');
    expect(JSON.parse(operation.mintsJson)).toEqual([mint]);
    expect(PaymentRequest.fromEncodedRequest(operation.encodedRequest).mints).toEqual([mint]);
    const attempts = db.table('coco_cashu_payment_request_receive_attempts');
    expect(
      await attempts.where('[requestOperationId+payloadHash]').equals(['op', oldHash]).count(),
    ).toBe(0);
    const attempt = await attempts
      .where('[requestId+payloadHash]')
      .equals(['request', newHash])
      .first();
    const expectedProofs = [{ ...proofs[0], mintUrl: mint }];
    expect(JSON.parse(attempt.payloadJson)).toMatchObject({ mint, proofs: expectedProofs });
    const receive = await db.table('coco_cashu_receive_operations').get('receive');
    expect(JSON.parse(receive.inputProofsJson)).toEqual(expectedProofs);
  });
});

it('rolls back canonical mint URLs on a compound key collision', async () => {
  await withLegacyWallet(async (legacy, { db }) => {
    const counters = [
      { mintUrl, keysetId: 'key', counter: 1 },
      { mintUrl: legacyUrl, keysetId: 'key', counter: 2 },
    ];
    await legacy.table('coco_cashu_counters').bulkAdd(counters);
    legacy.close();
    await expect(db.open()).rejects.toThrow();
    await legacy.open();
    expect(await legacy.table('coco_cashu_mints').toArray()).toEqual([
      { mintUrl: legacyUrl, trusted: false },
    ]);
    expect(await legacy.table('coco_cashu_counters').toArray()).toEqual(counters);
  });
});
