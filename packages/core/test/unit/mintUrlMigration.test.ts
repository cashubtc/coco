import { describe, expect, it } from 'bun:test';
import { MintUrlMigrationConflictError } from '../../models/Error.ts';
import {
  assertNoMintUrlMigrationConflicts,
  normalizeMintsJsonArray,
  normalizeMintSwapRecordJson,
  normalizeTokenJsonMintUrl,
  planMintUrlMigration,
  reconcileAuthSessionRows,
  reconcileCanonicalMintQuoteRows,
  reconcileCounterRows,
  reconcileKeysetRows,
  reconcileLegacyMintQuoteRows,
  reconcileMeltQuoteRows,
  reconcileMintRows,
  reconcileProofRows,
  reconcileSendHistoryRows,
  tryNormalizePersistedMintUrl,
} from '../../repositories/mintUrlMigration.ts';

describe('mintUrlMigration reconciliation rules', () => {
  const canonical = 'https://mint.example.com';

  describe('tryNormalizePersistedMintUrl', () => {
    it('normalizes valid URLs and returns a conflict for malformed URLs', () => {
      expect(
        tryNormalizePersistedMintUrl('coco_cashu_mints', 'k', 'https://MINT.EXAMPLE.COM///'),
      ).toEqual({ ok: true, canonicalMintUrl: canonical });

      const failed = tryNormalizePersistedMintUrl('coco_cashu_mints', 'bad', 'not-a-url');
      expect(failed.ok).toBe(false);
      if (!failed.ok) {
        expect(failed.conflict.table).toBe('coco_cashu_mints');
        expect(failed.conflict.key).toBe('bad');
      }
    });
  });

  describe('reconcileMintRows', () => {
    it('preserves updatedAt for a single renamed mint row', () => {
      const merged = reconcileMintRows(canonical, [
        {
          mintUrl: `${canonical}/`,
          name: 'Mint A',
          mintInfo: '{"name":"Mint A"}',
          trusted: true,
          createdAt: 100,
          updatedAt: 250,
        },
      ]);

      expect(merged).toEqual({
        mintUrl: canonical,
        name: 'Mint A',
        mintInfo: '{"name":"Mint A"}',
        trusted: true,
        createdAt: 100,
        updatedAt: 250,
      });
    });

    it('uses untrusted if any conflicting record is untrusted and resets updatedAt to 0', () => {
      const merged = reconcileMintRows(canonical, [
        {
          mintUrl: canonical,
          name: 'Old Name',
          mintInfo: '{"name":"Old"}',
          trusted: true,
          createdAt: 200,
          updatedAt: 300,
        },
        {
          mintUrl: `${canonical}//`,
          name: 'New Name',
          mintInfo: '{"name":"New"}',
          trusted: false,
          createdAt: 100,
          updatedAt: 500,
        },
      ]);

      expect(merged).toEqual({
        mintUrl: canonical,
        name: 'New Name',
        mintInfo: '{"name":"New"}',
        trusted: false,
        createdAt: 100,
        updatedAt: 0,
      });
    });

    it('keeps trusted=true when all conflicting records are trusted and resets updatedAt to 0', () => {
      const merged = reconcileMintRows(canonical, [
        {
          mintUrl: canonical,
          name: 'Canonical',
          mintInfo: '{}',
          trusted: true,
          createdAt: 10,
          updatedAt: 50,
        },
        {
          mintUrl: `${canonical}/`,
          name: 'Variant',
          mintInfo: '{}',
          trusted: true,
          createdAt: 20,
          updatedAt: 40,
        },
      ]);

      expect(merged.trusted).toBe(true);
      expect(merged.updatedAt).toBe(0);
      expect(merged.name).toBe('Canonical');
    });
  });

  describe('reconcileCounterRows', () => {
    it('takes MAX(counter) per ADR-0019', () => {
      expect(
        reconcileCounterRows(canonical, [
          { mintUrl: `${canonical}/`, keysetId: 'ks1', counter: 12 },
          { mintUrl: canonical, keysetId: 'ks1', counter: 42 },
          { mintUrl: `${canonical}//`, keysetId: 'ks1', counter: 7 },
        ]),
      ).toEqual({ mintUrl: canonical, keysetId: 'ks1', counter: 42 });
    });
  });

  describe('reconcileKeysetRows', () => {
    it('auto-merges compatible keysets and backfills empty keypairs', () => {
      const result = reconcileKeysetRows(canonical, [
        {
          mintUrl: `${canonical}/`,
          id: 'ks1',
          unit: 'SAT',
          keypairs: '{}',
          active: 0,
          feePpk: 100,
          finalExpiry: null,
          updatedAt: 100,
        },
        {
          mintUrl: canonical,
          id: 'ks1',
          unit: 'sat',
          keypairs: '{"1":"02abc"}',
          active: 1,
          feePpk: 0,
          finalExpiry: 9999,
          updatedAt: 200,
        },
      ]);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.merged).toEqual({
          mintUrl: canonical,
          id: 'ks1',
          unit: 'sat',
          keypairs: '{"1":"02abc"}',
          active: 1,
          feePpk: 0,
          finalExpiry: 9999,
          updatedAt: 200,
        });
      }
    });

    it('rejects conflicting keypairs for the same keyset id (NUT-02)', () => {
      const result = reconcileKeysetRows(canonical, [
        {
          mintUrl: `${canonical}/`,
          id: 'ks1',
          unit: 'sat',
          keypairs: '{"1":"02aaa"}',
          active: 1,
          feePpk: 0,
          finalExpiry: null,
          updatedAt: 100,
        },
        {
          mintUrl: canonical,
          id: 'ks1',
          unit: 'sat',
          keypairs: '{"1":"02bbb"}',
          active: 1,
          feePpk: 0,
          finalExpiry: null,
          updatedAt: 200,
        },
      ]);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.conflict.table).toBe('coco_cashu_keysets');
        expect(result.conflict.key).toBe('ks1');
      }
    });
  });

  describe('reconcileAuthSessionRows', () => {
    it('keeps latest expiry and unions BAT pools deduped by secret', () => {
      const result = reconcileAuthSessionRows(canonical, [
        {
          mintUrl: `${canonical}/`,
          accessToken: 'old-tok',
          refreshToken: 'old-ref',
          expiresAt: 100,
          scope: 'mint',
          batPoolJson: JSON.stringify([
            { id: 'k1', amount: '1', secret: 's1', C: 'c1' },
            { id: 'k1', amount: '1', secret: 's2', C: 'c2' },
          ]),
        },
        {
          mintUrl: canonical,
          accessToken: 'new-tok',
          refreshToken: 'new-ref',
          expiresAt: 200,
          scope: 'mint melt',
          batPoolJson: JSON.stringify([
            { id: 'k1', amount: '1', secret: 's2', C: 'c2' },
            { id: 'k1', amount: '1', secret: 's3', C: 'c3' },
          ]),
        },
      ]);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.merged.accessToken).toBe('new-tok');
        expect(result.merged.expiresAt).toBe(200);
        expect(JSON.parse(result.merged.batPoolJson!)).toHaveLength(3);
      }
    });
  });

  describe('reconcileProofRows', () => {
    const baseProof = {
      mintUrl: canonical,
      id: 'ks1',
      unit: 'sat',
      amount: '16',
      secret: 'super-secret-bearer-token',
      C: '02c-value',
      dleqJson: null,
      witnessJson: null,
      state: 'ready' as const,
      createdAt: 100,
      usedByOperationId: null,
      createdByOperationId: null,
    };

    it('reconciles unowned ready vs spent proofs to spent and backfills metadata', () => {
      const result = reconcileProofRows(canonical, [
        { ...baseProof, mintUrl: `${canonical}/`, state: 'ready', dleqJson: '{"e":"1","s":"2"}' },
        { ...baseProof, mintUrl: canonical, state: 'spent', createdAt: 90 },
      ]);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.merged.state).toBe('spent');
        expect(result.merged.createdAt).toBe(90);
        expect(result.merged.dleqJson).toBe('{"e":"1","s":"2"}');
      }
    });

    it('rejects non-terminal state conflicts without exposing the raw proof secret', () => {
      const result = reconcileProofRows(canonical, [
        { ...baseProof, mintUrl: `${canonical}/`, state: 'inflight' },
        { ...baseProof, mintUrl: canonical, state: 'ready' },
      ]);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.conflict.key).not.toContain(baseProof.secret);
        expect(result.conflict.reason).not.toContain(baseProof.secret);
        expect(result.conflict.key).toBe('keyset:ks1:amount:16');
      }
    });

    it('rejects conflicting operation ownership even for ready vs spent', () => {
      const result = reconcileProofRows(canonical, [
        { ...baseProof, mintUrl: `${canonical}/`, state: 'ready', usedByOperationId: 'op-1' },
        { ...baseProof, mintUrl: canonical, state: 'spent', usedByOperationId: null },
      ]);

      expect(result.ok).toBe(false);
    });

    it('rejects conflicting cryptographic fields', () => {
      const result = reconcileProofRows(canonical, [
        { ...baseProof, mintUrl: `${canonical}/`, C: '02different' },
        { ...baseProof, mintUrl: canonical },
      ]);

      expect(result.ok).toBe(false);
    });
  });

  describe('reconcileCanonicalMintQuoteRows', () => {
    const baseQuote = {
      mintUrl: canonical,
      method: 'bolt11',
      quoteId: 'q1',
      state: 'UNPAID' as const,
      request: 'lnbc1...',
      amount: '100',
      unit: 'sat',
      expiry: 1000,
      pubkey: null,
      quoteDataJson: '{}',
      amountPaid: '0',
      amountIssued: '0',
      remoteUpdatedAt: null,
      lastObservedRemoteState: 'UNPAID',
      lastObservedRemoteStateAt: 1000,
      reusable: 0,
      createdAt: 100,
      updatedAt: 200,
    };

    it('auto-merges when one row monotonically dominates the other', () => {
      const result = reconcileCanonicalMintQuoteRows(canonical, [
        { ...baseQuote, mintUrl: `${canonical}/`, createdAt: 50 },
        {
          ...baseQuote,
          mintUrl: canonical,
          state: 'ISSUED',
          amountPaid: '100',
          amountIssued: '100',
          lastObservedRemoteState: 'ISSUED',
          updatedAt: 500,
        },
      ]);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.merged.state).toBe('ISSUED');
        expect(result.merged.amountPaid).toBe('100');
        expect(result.merged.createdAt).toBe(50);
        expect(result.merged.updatedAt).toBe(500);
      }
    });

    it('rejects divergent reusable quote accounting when neither row dominates', () => {
      const result = reconcileCanonicalMintQuoteRows(canonical, [
        {
          ...baseQuote,
          mintUrl: `${canonical}/`,
          reusable: 1,
          state: null,
          amountPaid: '200',
          amountIssued: '50',
        },
        {
          ...baseQuote,
          mintUrl: canonical,
          reusable: 1,
          state: null,
          amountPaid: '100',
          amountIssued: '100',
        },
      ]);

      expect(result.ok).toBe(false);
    });
  });

  describe('reconcileMeltQuoteRows', () => {
    const baseMelt = {
      mintUrl: canonical,
      method: 'bolt11',
      quoteId: 'mq1',
      state: 'UNPAID' as const,
      request: 'lnbc1...',
      amount: '50',
      unit: 'sat',
      expiry: 1000,
      fee_reserve: '2',
      payment_preimage: null,
      fee_options_json: null,
      outpoint: null,
      changeJson: null,
      lastObservedRemoteState: 'UNPAID',
      lastObservedRemoteStateAt: 1000,
      createdAt: 100,
      updatedAt: 200,
    };

    it('reconciles terminal PAID over UNPAID/PENDING and preserves preimage', () => {
      const result = reconcileMeltQuoteRows(canonical, [
        { ...baseMelt, mintUrl: `${canonical}/`, state: 'PENDING', createdAt: 80 },
        {
          ...baseMelt,
          mintUrl: canonical,
          state: 'PAID',
          payment_preimage: 'preimage-hex',
          updatedAt: 300,
        },
      ]);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.merged.state).toBe('PAID');
        expect(result.merged.payment_preimage).toBe('preimage-hex');
        expect(result.merged.createdAt).toBe(80);
      }
    });

    it('rejects PENDING vs UNPAID non-terminal conflicts', () => {
      const result = reconcileMeltQuoteRows(canonical, [
        { ...baseMelt, mintUrl: `${canonical}/`, state: 'PENDING' },
        { ...baseMelt, mintUrl: canonical, state: 'UNPAID' },
      ]);

      expect(result.ok).toBe(false);
    });
  });

  describe('reconcileLegacyMintQuoteRows & reconcileSendHistoryRows', () => {
    it('advances legacy mint quote state monotonically', () => {
      const result = reconcileLegacyMintQuoteRows(canonical, [
        {
          mintUrl: `${canonical}/`,
          quote: 'lq1',
          state: 'UNPAID',
          request: 'lnbc1',
          amount: '10',
          unit: 'sat',
          expiry: 100,
          pubkey: null,
        },
        {
          mintUrl: canonical,
          quote: 'lq1',
          state: 'PAID',
          request: 'lnbc1',
          amount: '10',
          unit: 'sat',
          expiry: 100,
          pubkey: null,
        },
      ]);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.merged.state).toBe('PAID');
      }
    });

    it('deduplicates identical send history entries after normalizing tokenJson.mint', () => {
      const result = reconcileSendHistoryRows(canonical, [
        {
          id: 5,
          mintUrl: `${canonical}/`,
          type: 'send',
          unit: 'sat',
          amount: '25',
          createdAt: 1000,
          quoteId: null,
          state: 'finalized',
          paymentRequest: null,
          tokenJson: JSON.stringify({ mint: `${canonical}//`, proofs: [], unit: 'sat' }),
          metadata: null,
          operationId: 'send-1',
        },
        {
          id: 2,
          mintUrl: canonical,
          type: 'send',
          unit: 'sat',
          amount: '25',
          createdAt: 1000,
          quoteId: null,
          state: 'finalized',
          paymentRequest: null,
          tokenJson: JSON.stringify({ mint: canonical, proofs: [], unit: 'sat' }),
          metadata: null,
          operationId: 'send-1',
        },
      ]);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.merged.id).toBe(2);
        expect(JSON.parse(result.merged.tokenJson!).mint).toBe(canonical);
      }
    });
  });

  describe('JSON normalization helpers & conflict error', () => {
    it('normalizes tokenJson, mintsJson, and MintSwap recordJson', () => {
      const tokenRes = normalizeTokenJsonMintUrl(
        'coco_cashu_send_operations',
        'send-1',
        JSON.stringify({ mint: `${canonical}///`, proofs: [] }),
      );
      expect(tokenRes.ok).toBe(true);
      if (tokenRes.ok) {
        expect(tokenRes.changed).toBe(true);
        expect(JSON.parse(tokenRes.value!).mint).toBe(canonical);
      }

      const mintsRes = normalizeMintsJsonArray(
        'coco_cashu_payment_request_receive_operations',
        'pr-1',
        JSON.stringify([`${canonical}//`, `${canonical}/`, 'https://other.example.com///']),
      );
      expect(mintsRes.ok).toBe(true);
      if (mintsRes.ok) {
        expect(mintsRes.changed).toBe(true);
        expect(JSON.parse(mintsRes.value)).toEqual([canonical, 'https://other.example.com']);
      }

      const swapRes = normalizeMintSwapRecordJson(
        'swap-1',
        JSON.stringify({
          id: 'swap-1',
          sourceMintUrl: `${canonical}//`,
          destinationMintUrl: 'https://dest.example.com///',
          sourceQuote: { mintUrl: `${canonical}//`, method: 'bolt11', quoteId: 'sq' },
          destinationQuote: {
            mintUrl: 'https://dest.example.com///',
            method: 'bolt11',
            quoteId: 'dq',
          },
        }),
      );
      expect(swapRes.ok).toBe(true);
      if (swapRes.ok) {
        expect(swapRes.changed).toBe(true);
        const parsed = JSON.parse(swapRes.value);
        expect(parsed.sourceMintUrl).toBe(canonical);
        expect(parsed.destinationMintUrl).toBe('https://dest.example.com');
        expect(parsed.sourceQuote.mintUrl).toBe(canonical);
        expect(parsed.destinationQuote.mintUrl).toBe('https://dest.example.com');
      }
    });

    it('throws MintUrlMigrationConflictError when conflicts are present', () => {
      expect(() => assertNoMintUrlMigrationConflicts([])).not.toThrow();
      expect(() =>
        assertNoMintUrlMigrationConflicts([
          {
            table: 'coco_cashu_melt_operations',
            canonicalMintUrl: canonical,
            sourceMintUrls: [canonical, `${canonical}/`],
            key: 'q1',
            reason: 'Duplicate melt operations for quote',
          },
        ]),
      ).toThrow(MintUrlMigrationConflictError);
    });
  });

  describe('planMintUrlMigration', () => {
    function emptySnapshot() {
      return {
        mints: [],
        keysets: [],
        counters: [],
        authSessions: [],
        proofs: [],
        legacyMintQuotes: [],
        canonicalMintQuotes: [],
        meltQuotes: [],
        history: [],
        sendOperations: [],
        meltOperations: [],
        receiveOperations: [],
        mintOperations: [],
        batchMintOperations: [],
        batchMintMembers: [],
        mintSwapOperations: [],
        paymentRequestReceiveOperations: [],
        paymentRequestReceiveAttempts: [],
      };
    }

    it('produces empty mutations when all persisted URLs are already canonical', () => {
      const plan = planMintUrlMigration({
        ...emptySnapshot(),
        mints: [
          {
            mintUrl: canonical,
            name: 'Mint',
            mintInfo: '{}',
            trusted: true,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
        counters: [{ mintUrl: canonical, keysetId: 'ks1', counter: 3 }],
      });

      expect(plan.mints).toEqual([]);
      expect(plan.counters).toEqual([]);
    });

    it('aggregates tricky conflicts across multiple tables before throwing', () => {
      let caught: unknown;
      try {
        planMintUrlMigration({
          ...emptySnapshot(),
          meltOperations: [
            { id: 'm1', mintUrl: canonical, quoteId: 'q1' },
            { id: 'm2', mintUrl: `${canonical}///`, quoteId: 'q1' },
          ],
          batchMintMembers: [
            { operationId: 'b1', ordinal: 0, mintUrl: canonical, quoteId: 'bq1' },
            { operationId: 'b1', ordinal: 1, mintUrl: `${canonical}/`, quoteId: 'bq1' },
          ],
          mintSwapOperations: [
            {
              id: 's1',
              sourceQuoteMintUrl: canonical,
              sourceQuoteMethod: 'bolt11',
              sourceQuoteId: 'sq1',
              destinationQuoteMintUrl: 'https://dest.example.com',
              destinationQuoteMethod: 'bolt11',
              destinationQuoteId: 'dq1',
              recordJson: '{}',
            },
            {
              id: 's2',
              sourceQuoteMintUrl: `${canonical}//`,
              sourceQuoteMethod: 'bolt11',
              sourceQuoteId: 'sq1',
              destinationQuoteMintUrl: 'https://dest.example.com///',
              destinationQuoteMethod: 'bolt11',
              destinationQuoteId: 'dq1',
              recordJson: '{}',
            },
          ],
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(MintUrlMigrationConflictError);
      const conflictTables = (caught as MintUrlMigrationConflictError).conflicts
        .map((c) => c.table)
        .sort();
      expect(conflictTables).toEqual([
        'coco_cashu_batch_mint_members',
        'coco_cashu_melt_operations',
        'coco_cashu_mint_swap_operations',
        'coco_cashu_mint_swap_operations',
      ]);
    });
  });
});
