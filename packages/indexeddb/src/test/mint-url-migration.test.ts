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
  coco_cashu_melt_quotes:
    '&[mintUrl+method+quoteId], &[mintUrl+quoteId], state, mintUrl, method',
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

describe('IndexedDB v37 mint URL canonicalization migration', () => {
  it('canonicalizes non-colliding mint URLs across stores and embedded JSON while preserving interior slashes', async () => {
    const name = `mint-url-migration-clean-${crypto.randomUUID()}`;
    const rawMint = 'https://MINT.EXAMPLE.COM:443///';
    const canonicalMint = 'https://mint.example.com';
    const rawInterior = 'https://mint.other.com//v1///';
    const canonicalInterior = 'https://mint.other.com//v1';

    const seed = new Dexie(name);
    seed.version(36).stores(version36Stores);
    const repositories = new IndexedDbRepositories({ name });

    try {
      await seed.open();
      await seed.table('coco_cashu_mints').add({
        mintUrl: rawMint,
        name: 'Mint A',
        mintInfo: '{}',
        trusted: true,
        createdAt: 100,
        updatedAt: 200,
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
      await seed.table('coco_cashu_receive_operations').add({
        id: 'recv-1',
        mintUrl: rawInterior,
        unit: 'sat',
        amount: '8',
        state: 'init',
        createdAt: 100,
        updatedAt: 200,
        inputProofsJson: '[]',
      });
      await seed.table('coco_cashu_mint_swap_operations').add({
        id: 'swap-1',
        state: 'preparing',
        revision: 0,
        createdAt: 100,
        updatedAt: 200,
        sourceQuoteMintUrl: rawMint,
        sourceQuoteMethod: 'bolt11',
        sourceQuoteId: 'sq-1',
        destinationQuoteMintUrl: rawInterior,
        destinationQuoteMethod: 'bolt11',
        destinationQuoteId: 'dq-1',
        sourceOperationId: 'melt-1',
        destinationOperationId: 'mint-1',
        recordJson: JSON.stringify({
          id: 'swap-1',
          sourceMintUrl: rawMint,
          destinationMintUrl: rawInterior,
          sourceQuote: { mintUrl: rawMint, method: 'bolt11', quoteId: 'sq-1' },
          destinationQuote: { mintUrl: rawInterior, method: 'bolt11', quoteId: 'dq-1' },
        }),
      });
      await seed.table('coco_cashu_payment_request_receive_operations').add({
        id: 'pr-1',
        encodedRequest: 'creqA...',
        state: 'active',
        transport: 'inband',
        amount: '10',
        unit: 'sat',
        mintsJson: JSON.stringify([rawMint, `${canonicalMint}/`, rawInterior]),
        singleUse: 1,
        createdAt: 100,
        updatedAt: 200,
      });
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

      const mint = await repositories.mintRepository.findMintByUrl(canonicalMint);
      expect(mint).toMatchObject({ mintUrl: canonicalMint, trusted: true, updatedAt: 200 });

      const sendRow = await repositories.db.table('coco_cashu_send_operations').get('send-1');
      expect(sendRow.mintUrl).toBe(canonicalMint);
      expect(JSON.parse(sendRow.tokenJson).mint).toBe(canonicalMint);

      const recvRow = await repositories.db.table('coco_cashu_receive_operations').get('recv-1');
      expect(recvRow.mintUrl).toBe(canonicalInterior);

      const swapRow = await repositories.db.table('coco_cashu_mint_swap_operations').get('swap-1');
      expect(swapRow.sourceQuoteMintUrl).toBe(canonicalMint);
      expect(swapRow.destinationQuoteMintUrl).toBe(canonicalInterior);
      expect(JSON.parse(swapRow.recordJson)).toMatchObject({
        sourceMintUrl: canonicalMint,
        destinationMintUrl: canonicalInterior,
        sourceQuote: { mintUrl: canonicalMint },
        destinationQuote: { mintUrl: canonicalInterior },
      });

      const prRow = await repositories.db
        .table('coco_cashu_payment_request_receive_operations')
        .get('pr-1');
      expect(JSON.parse(prRow.mintsJson)).toEqual([canonicalMint, canonicalInterior]);

      const memberRow = await repositories.db
        .table('coco_cashu_batch_mint_members')
        .get(['batch-1', 0]);
      expect(memberRow.mintUrl).toBe(canonicalMint);
    } finally {
      seed.close();
      repositories.db.close();
      await Dexie.delete(name);
    }
  });

  it('auto-reconciles easy collisions across mints, counters, proofs, and quotes', async () => {
    const name = `mint-url-migration-easy-${crypto.randomUUID()}`;
    const canonical = 'https://mint.example.com';
    const variant = 'https://mint.example.com//';

    const seed = new Dexie(name);
    seed.version(36).stores(version36Stores);
    const repositories = new IndexedDbRepositories({ name });

    try {
      await seed.open();
      await seed.table('coco_cashu_mints').bulkAdd([
        {
          mintUrl: canonical,
          name: 'Old',
          mintInfo: '{}',
          trusted: true,
          createdAt: 100,
          updatedAt: 200,
        },
        {
          mintUrl: variant,
          name: 'Fresh',
          mintInfo: '{}',
          trusted: false,
          createdAt: 150,
          updatedAt: 400,
        },
      ]);
      await seed.table('coco_cashu_counters').bulkAdd([
        { mintUrl: canonical, keysetId: 'ks1', counter: 11 },
        { mintUrl: variant, keysetId: 'ks1', counter: 33 },
      ]);
      await seed.table('coco_cashu_proofs').bulkAdd([
        {
          mintUrl: variant,
          id: 'ks1',
          unit: 'sat',
          amount: '4',
          secret: 'sec-disjoint',
          C: '02d',
          state: 'ready',
          createdAt: 100,
        },
        {
          mintUrl: variant,
          id: 'ks1',
          unit: 'sat',
          amount: '8',
          secret: 'sec-overlap',
          C: '02o',
          witness: '{"signatures":["sig"]}',
          state: 'ready',
          createdAt: 90,
        },
        {
          mintUrl: canonical,
          id: 'ks1',
          unit: 'sat',
          amount: '8',
          secret: 'sec-overlap',
          C: '02o',
          state: 'spent',
          createdAt: 120,
        },
      ]);
      await seed.table('coco_cashu_melt_quotes').bulkAdd([
        {
          mintUrl: variant,
          method: 'bolt11',
          quoteId: 'mq1',
          quote: 'mq1',
          state: 'PENDING',
          request: 'lnbc1',
          amount: '50',
          unit: 'sat',
          expiry: 900,
          fee_reserve: '2',
          createdAt: 10,
          updatedAt: 20,
        },
        {
          mintUrl: canonical,
          method: 'bolt11',
          quoteId: 'mq1',
          quote: 'mq1',
          state: 'PAID',
          request: 'lnbc1',
          amount: '50',
          unit: 'sat',
          expiry: 900,
          fee_reserve: '2',
          payment_preimage: 'preimage-1',
          createdAt: 15,
          updatedAt: 50,
        },
      ]);
      seed.close();

      await repositories.init();
      await repositories.db.open();

      const mints = await repositories.mintRepository.getAllMints();
      expect(mints).toEqual([
        {
          mintUrl: canonical,
          name: 'Fresh',
          mintInfo: {},
          trusted: false,
          createdAt: 100,
          updatedAt: 0,
        },
      ]);

      expect(await repositories.counterRepository.getCounter(canonical, 'ks1')).toEqual({
        mintUrl: canonical,
        keysetId: 'ks1',
        counter: 33,
      });

      const overlap = await repositories.db
        .table('coco_cashu_proofs')
        .get([canonical, 'sec-overlap']);
      expect(overlap).toMatchObject({
        mintUrl: canonical,
        state: 'spent',
        witness: '{"signatures":["sig"]}',
      });

      const meltQuote = await repositories.meltQuoteRepository.getMeltQuote(
        canonical,
        'bolt11',
        'mq1',
      );
      expect(meltQuote).toMatchObject({
        mintUrl: canonical,
        state: 'PAID',
        payment_preimage: 'preimage-1',
      });
    } finally {
      seed.close();
      repositories.db.close();
      await Dexie.delete(name);
    }
  });

  it('aborts atomically on tricky collisions without upgrading past v36 or leaking secrets', async () => {
    const name = `mint-url-migration-tricky-${crypto.randomUUID()}`;
    const canonical = 'https://mint.example.com';
    const variant = 'https://mint.example.com///';
    const rawSecret = 'do-not-leak-idb-secret';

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
          secret: rawSecret,
          C: '02c',
          state: 'inflight',
          createdAt: 100,
        },
        {
          mintUrl: variant,
          id: 'ks1',
          unit: 'sat',
          amount: '16',
          secret: rawSecret,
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
            ? ((caught as { inner: MintUrlMigrationConflictError }).inner)
            : null;
      expect(conflictError).toBeInstanceOf(MintUrlMigrationConflictError);
      expect(conflictError!.message).not.toContain(rawSecret);
      expect(conflictError!.conflicts).toHaveLength(1);
      expect(conflictError!.conflicts[0]!.table).toBe('coco_cashu_proofs');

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
