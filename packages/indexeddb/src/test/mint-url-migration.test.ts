import Dexie from 'dexie';
import { describe, expect, it } from 'vitest';
import { MintUrlMigrationConflictError } from '@cashu/coco-core';
import { IndexedDbRepositories } from '../index.ts';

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

describe('IndexedDB v37 mint URL migration wiring', () => {
  it('loads Dexie-specific shapes, applies PK merges and in-place updates through planMintUrlMigration', async () => {
    const name = `mint-url-migration-wire-${crypto.randomUUID()}`;
    const rawMint = 'https://MINT.EXAMPLE.COM:443///';
    const canonicalMint = 'https://mint.example.com';

    const seed = new Dexie(name);
    seed.version(36).stores(version36Stores);
    const repositories = new IndexedDbRepositories({ name });

    try {
      await seed.open();
      // Exercises boolean `trusted`, PK delete+put merge, and `updatedAt = 0`
      await seed.table('coco_cashu_mints').bulkAdd([
        {
          mintUrl: canonicalMint,
          name: 'Old',
          mintInfo: '{}',
          trusted: true,
          createdAt: 100,
          updatedAt: 200,
        },
        {
          mintUrl: rawMint,
          name: 'Fresh',
          mintInfo: '{}',
          trusted: false,
          createdAt: 150,
          updatedAt: 400,
        },
      ]);
      // Exercises IDB `witness` field mapping (vs SQL `witnessJson`) + compound PK merge
      await seed.table('coco_cashu_proofs').bulkAdd([
        {
          mintUrl: rawMint,
          id: 'ks1',
          unit: 'sat',
          amount: '8',
          secret: 'sec-1',
          C: '02o',
          witness: '{"signatures":["sig"]}',
          state: 'ready',
          createdAt: 90,
        },
        {
          mintUrl: canonicalMint,
          id: 'ks1',
          unit: 'sat',
          amount: '8',
          secret: 'sec-1',
          C: '02o',
          state: 'spent',
          createdAt: 120,
        },
      ]);
      // Exercises IDB object-typed `fee_options` / `change` and legacy `quote` mirror
      await seed.table('coco_cashu_melt_quotes').add({
        mintUrl: rawMint,
        method: 'bolt11',
        quoteId: 'mq-1',
        quote: 'mq-1',
        state: 'UNPAID',
        request: 'lnbc1',
        amount: '50',
        unit: 'sat',
        expiry: 900,
        fee_reserve: '2',
        fee_options: [{ fee_index: 0, fee_reserve: '2', estimated_blocks: 1 }],
        change: [],
        createdAt: 10,
        updatedAt: 20,
      });
      // Exercises Dexie `.update()` preserving object-typed `metadata` + normalizing `tokenJson`
      await seed.table('coco_cashu_history').add({
        mintUrl: rawMint,
        type: 'send',
        unit: 'sat',
        amount: '8',
        createdAt: 1000,
        state: 'pending',
        tokenJson: JSON.stringify({ mint: rawMint, proofs: [], unit: 'sat' }),
        metadata: { note: 'keep-me' },
        operationId: 'send-1',
      });
      await seed.table('coco_cashu_send_operations').add({
        id: 'send-1',
        mintUrl: rawMint,
        amount: '8',
        unit: 'sat',
        state: 'pending',
        createdAt: 100,
        updatedAt: 200,
        revision: 0,
        method: 'default',
        methodDataJson: '{}',
        tokenJson: JSON.stringify({ mint: rawMint, proofs: [], unit: 'sat' }),
      });
      // Exercises compound key `.update([operationId, ordinal])`
      await seed.table('coco_cashu_batch_mint_operations').add({
        id: 'batch-1',
        mintUrl: rawMint,
        method: 'bolt11',
        unit: 'sat',
        state: 'executing',
        createdAt: 100,
        updatedAt: 200,
        error: null,
        terminalFailureJson: null,
        outputDataJson: '{}',
      });
      await seed.table('coco_cashu_batch_mint_members').add({
        operationId: 'batch-1',
        ordinal: 0,
        mintUrl: rawMint,
        quoteId: 'q1',
        amount: '10',
        request: 'lnbc1',
        pubkey: null,
      });
      seed.close();

      await repositories.init();
      await repositories.db.open();

      expect(await repositories.mintRepository.getAllMints()).toEqual([
        {
          mintUrl: canonicalMint,
          name: 'Fresh',
          mintInfo: {},
          trusted: false,
          createdAt: 100,
          updatedAt: 0,
        },
      ]);
      expect(
        await repositories.db.table('coco_cashu_proofs').get([canonicalMint, 'sec-1']),
      ).toMatchObject({
        mintUrl: canonicalMint,
        state: 'spent',
        witness: '{"signatures":["sig"]}',
      });
      expect(
        await repositories.db
          .table('coco_cashu_melt_quotes')
          .get([canonicalMint, 'bolt11', 'mq-1']),
      ).toMatchObject({
        mintUrl: canonicalMint,
        quote: 'mq-1',
        fee_options: [{ fee_index: 0, fee_reserve: '2', estimated_blocks: 1 }],
        change: [],
      });
      const historyRows = await repositories.db.table('coco_cashu_history').toArray();
      expect(historyRows).toHaveLength(1);
      expect(historyRows[0]).toMatchObject({
        mintUrl: canonicalMint,
        metadata: { note: 'keep-me' },
      });
      expect(JSON.parse(historyRows[0].tokenJson).mint).toBe(canonicalMint);

      const sendRow = await repositories.db.table('coco_cashu_send_operations').get('send-1');
      expect(sendRow.mintUrl).toBe(canonicalMint);
      expect(JSON.parse(sendRow.tokenJson).mint).toBe(canonicalMint);
      expect(
        await repositories.db.table('coco_cashu_batch_mint_members').get(['batch-1', 0]),
      ).toMatchObject({ mintUrl: canonicalMint });
    } finally {
      seed.close();
      repositories.db.close();
      await Dexie.delete(name);
    }
  });

  it('rolls back the versionchange transaction and stays at v36 on conflict', async () => {
    const name = `mint-url-migration-rollback-${crypto.randomUUID()}`;
    const canonical = 'https://mint.example.com';
    const variant = 'https://mint.example.com///';

    const seed = new Dexie(name);
    seed.version(36).stores(version36Stores);
    const repositories = new IndexedDbRepositories({ name });
    const reopened = new Dexie(name);

    try {
      await seed.open();
      await seed.table('coco_cashu_mints').bulkAdd([
        {
          mintUrl: canonical,
          name: 'A',
          mintInfo: '{}',
          trusted: true,
          createdAt: 10,
          updatedAt: 20,
        },
        {
          mintUrl: variant,
          name: 'B',
          mintInfo: '{}',
          trusted: true,
          createdAt: 10,
          updatedAt: 30,
        },
      ]);
      await seed.table('coco_cashu_proofs').bulkAdd([
        {
          mintUrl: canonical,
          id: 'ks1',
          unit: 'sat',
          amount: '16',
          secret: 'sec-1',
          C: '02c',
          state: 'inflight',
          createdAt: 100,
        },
        {
          mintUrl: variant,
          id: 'ks1',
          unit: 'sat',
          amount: '16',
          secret: 'sec-1',
          C: '02c',
          state: 'ready',
          createdAt: 100,
        },
      ]);
      seed.close();

      await repositories.init();

      let caught: unknown;
      try {
        await repositories.db.open();
      } catch (error) {
        caught = error;
      }

      const conflictError =
        caught instanceof MintUrlMigrationConflictError
          ? caught
          : (caught as { inner?: unknown })?.inner instanceof MintUrlMigrationConflictError
            ? (caught as { inner: MintUrlMigrationConflictError }).inner
            : null;
      expect(conflictError).toBeInstanceOf(MintUrlMigrationConflictError);

      repositories.db.close();
      await reopened.open();
      expect(reopened.verno).toBe(36);
      const mintUrls = (await reopened.table('coco_cashu_mints').toArray())
        .map((row: { mintUrl: string }) => row.mintUrl)
        .sort();
      expect(mintUrls).toEqual([canonical, variant]);
    } finally {
      reopened.close();
      seed.close();
      repositories.db.close();
      await Dexie.delete(name);
    }
  });
});
