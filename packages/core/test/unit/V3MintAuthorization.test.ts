import {
  Amount,
  OutputData,
  type OutputDataCreator,
  Wallet,
  bytesToHex,
  deserializeMintKeys,
  hexToBytes,
  pointFromHexG1,
  pointFromHexG2,
  schnorrVerifyDigest,
  verifyUnblindedSignatureBls,
} from '@cashu/cashu-ts';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v3Id, v3Keys, v3Seed } from '../../../adapter-tests/src/fixtures/v3.ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import {
  MintQuoteKeyError,
  MintQuoteValidationError,
  ProofValidationError,
} from '../../models/Error.ts';
import { admitBatchMint } from '../../operations/batchMint/BatchMintTransitions.ts';
import { beginMintExecution } from '../../operations/mint/MintTransitions.ts';
import { toCachedKeyset } from '../../proofs/KeysetSelection.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import {
  createBatchMintHarness,
  foreignKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';
import { outputKeysetServices } from '../fixtures/OutputKeysetHarness.ts';
import { v3MintTranscript } from '../fixtures/V3MintTranscript.ts';

// Public NUT-00 partial mint vector. The mint keyset is NUT-02 version 3, vector 1.
// https://github.com/cashubtc/nuts/blob/91c7cde16c5dbd16b5aff9251be5b5924f8838c3/tests/00-tests.md#L286-L301
const quoteId = 'quote-mint-0004';
const pubkey = '0292905560a6a511a13e383ee27e220aeffc85b7a7bc293e6935b1d3678d209812';
const secretKey = hexToBytes('8140af6b627ddf38f9148c7266dca12d396de9266859648df699727c5b205a99');
const mintKey = (value: number) => hexToBytes(value.toString(16).padStart(64, '0'));
const keys = {
  keysetId: v3Id,
  pubKeys: deserializeMintKeys(v3Keys.keys),
  privKeys: { 1: mintKey(7), 2: mintKey(13), 4: mintKey(29), 8: mintKey(71) },
};
const draw = Amount.from(4);

describe.each(['memory', 'sqlite'] as const)('Individual v3 Mint Operations (%s)', (adapter) => {
  let directory: string | undefined;
  let database: Database | undefined;
  let sessionDatabase: Database | undefined;
  let h: BatchMintHarness;
  let services: ReturnType<typeof outputKeysetServices>;
  const mintUrl = 'https://mint.test';
  const openDatabase = () =>
    directory ? new Database(join(directory, 'wallet.sqlite')) : undefined;
  const repositories = (database: Database) =>
    new SqlStorageRepositories({ database: new SqliteDb({ database }) });

  // Load the real Wallet directly from the test keysets below the public admission gates.
  async function startSession(creator?: OutputDataCreator) {
    // The test mint's setup connection stays open to check committed state independently.
    sessionDatabase = openDatabase();
    const repo = sessionDatabase ? repositories(sessionDatabase) : h.repo;
    await repo.init();
    services = outputKeysetServices(repo, v3Seed, creator);
    const wallet = await services.wallet.getWallet(mintUrl, 'sat');
    const { mintInfo } = await repo.mintRepository.getMintByUrl(mintUrl);
    const keysets = await repo.keysetRepository.getKeysetsByMintUrl(mintUrl);
    wallet.loadMintFromCache(mintInfo, { mintUrl, keysets: keysets.map(toCachedKeyset) });
  }

  async function restartSession(creator?: OutputDataCreator) {
    await services.mintSwap.dispose();
    sessionDatabase?.close();
    await startSession(creator);
  }

  beforeEach(async () => {
    directory = adapter === 'sqlite' ? mkdtempSync(join(tmpdir(), 'coco-mint-')) : undefined;
    database = openDatabase();
    const repo = database ? repositories(database) : new MemoryRepositories();
    const mint = new FakeBatchMint(mintUrl);
    mint.nut20 = false;
    mint.install();
    h = await createBatchMintHarness({ repo, mint, seed: v3Seed });
    mint.keysets.push({ unit: 'sat', active: true, keys });
    await repo.keysetRepository.addKeyset({
      mintUrl,
      id: v3Id,
      unit: 'sat',
      keypairs: v3Keys.keys,
      active: true,
      feePpk: 0,
    });
    await repo.keyRingRepository.setPersistedKeyPair({
      publicKeyHex: pubkey,
      secretKey,
      purpose: 'nut20_mint_quote',
    });
    await startSession();
  });

  afterEach(async () => {
    await services.mintSwap.dispose();
    await h.dispose();
    h.uninstall();
    sessionDatabase?.close();
    database?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  const reserve = (operationId: string) =>
    services.runner.run((tx) => tx.perform(beginMintExecution, { operationId, now: 2000 }));

  describe('BOLT11 quote locking without advertised NUT-20', () => {
    const purpose = 'nut20_mint_quote';
    const requests = () => h.mint.requests.filter(({ path }) => path === '/v1/mint/quote/bolt11');
    const create = (options: { locked?: boolean; ownedPubkey?: string } = {}) =>
      services.quoteLifecycle.createMintQuote(mintUrl, 'bolt11', {
        amount: { amount: draw, unit: 'sat' },
        ...options,
      });

    async function retireLegacy() {
      await h.repo.keysetRepository.updateKeyset({
        mintUrl,
        id: h.mint.keysetId(),
        unit: 'sat',
        active: false,
        feePpk: 0,
      });
      await restartSession();
    }

    it('uses the legacy lock policy when the v3 keyset has retired', async () => {
      await h.repo.keysetRepository.updateKeyset({
        mintUrl,
        id: v3Id,
        unit: 'sat',
        active: false,
        feePpk: 0,
      });
      await restartSession();
      expect((await create()).pubkey).toBeFalsy();
      await expect(create({ locked: true })).rejects.toBeInstanceOf(ProofValidationError);
      await expect(create({ ownedPubkey: pubkey })).rejects.toBeInstanceOf(ProofValidationError);
      expect(requests()).toHaveLength(1);
      expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBeNull();
    });

    it('rejects a changed key echo without downgrading the request', async () => {
      h.mint.createQuoteResponse = (quote) =>
        Response.json({ ...quote, pubkey: String(quote.pubkey).toUpperCase() });
      await expect(create()).rejects.toBeInstanceOf(MintQuoteValidationError);
      expect(requests()).toHaveLength(1);
      expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBe(0);
      expect(await services.quoteLifecycle.getPendingMintQuotes()).toEqual([]);
    });

    it.each(['mixed', 'v3-only'])(
      'persists fresh locks before requesting %s quotes and checks ownership',
      async (kind) => {
        if (kind === 'v3-only') await retireLegacy();
        const persisted: (string | undefined)[] = [];
        h.mint.createQuoteResponse = async (quote) => {
          persisted.push(
            (await h.repo.keyRingRepository.getPersistedKeyPair(String(quote.pubkey), purpose))
              ?.publicKeyHex,
          );
          return Response.json(quote);
        };
        const first = await create();
        const second = await create({ locked: true });
        const owned = await create({ ownedPubkey: pubkey });
        expect(first.pubkey).toBeTruthy();
        expect(second.pubkey).not.toBe(first.pubkey);
        expect(owned.pubkey).toBe(pubkey);
        expect(persisted).toEqual([first.pubkey, second.pubkey, pubkey]);
        await expect(create({ ownedPubkey: foreignKey.publicKeyHex })).rejects.toBeInstanceOf(
          MintQuoteKeyError,
        );
        expect(requests()).toHaveLength(3);
        expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBe(1);
        h.mint.quotes.get(first.quoteId)!.amountPaid = 4;
        await services.quoteLifecycle.refreshMintQuote(mintUrl, 'bolt11', first.quoteId);
        const pending = await services.mint.prepare(first, draw);
        expect(pending.outputData.keep[0]!.blindedMessage.id).toBe(v3Id);
        const result = await services.mint.execute(pending.id);
        expect(result.state).toBe('finalized');
        expect(result).not.toHaveProperty('startingAmountIssued');
      },
    );

    it('rejects unlocked v3-only requests before allocating a key or requesting a quote', async () => {
      await retireLegacy();
      await expect(create({ locked: false, ownedPubkey: pubkey })).rejects.toBeInstanceOf(
        MintQuoteValidationError,
      );
      await expect(create({ locked: false })).rejects.toBeInstanceOf(ProofValidationError);
      expect(requests()).toHaveLength(0);
      expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBeNull();
    });

    it('prepares and issues an explicitly unlocked mixed-mint quote on legacy outputs only', async () => {
      const quote = await create({ locked: false });
      expect(requests()[0]!.body).toEqual({ amount: 4, unit: 'sat' });
      expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBeNull();
      h.mint.quotes.get(quote.quoteId)!.amountPaid = 4;
      await services.quoteLifecycle.refreshMintQuote(mintUrl, 'bolt11', quote.quoteId);
      const pending = await services.mint.prepare(quote, draw);
      expect(pending.outputData.keep[0]!.blindedMessage.id).toBe(h.mint.keysetId());
      expect((await services.mint.execute(pending.id)).state).toBe('finalized');
      expect((await h.repo.proofRepository.getAllReadyProofs()).map(({ id }) => id)).toEqual([
        h.mint.keysetId(),
      ]);
    });

    it('propagates a remote 20009 without retrying or persisting an unlocked quote', async () => {
      h.mint.createQuoteResponse = () =>
        Response.json({ code: 20009, detail: 'quote lock required' }, { status: 400 });
      await expect(create({ locked: false })).rejects.toMatchObject({ code: 20009 });
      expect(requests()).toHaveLength(1);
      expect(await services.quoteLifecycle.getPendingMintQuotes()).toEqual([]);
      expect(await h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBeNull();
    });
  });

  describe('reusable reservations', () => {
    const method = 'onchain';
    const ref = { mintUrl, method, quoteId } as const;
    const prepareLegacy = () => h.coco.ops.mint.prepare({ quote: ref, amount: 4 });

    it('rolls back the position and reservation together if the transaction aborts', async () => {
      await h.quote({ method, quote: quoteId, pubkey, amountPaid: 8, amountIssued: 3 });
      const pending = await services.mint.prepare(ref, draw);
      const before = await services.mint.getOperation(pending.id);
      await expect(
        services.runner.run(async (tx) => {
          const { operation } = await tx.perform(beginMintExecution, {
            operationId: pending.id,
            now: 2000,
          });
          if (operation.state !== 'executing' || !operation.startingAmountIssued?.equals(3))
            throw new Error('Expected the authorized draw');
          throw new Error('Abort the reservation');
        }),
      ).rejects.toThrow('Abort the reservation');
      expect(await services.mint.getOperation(pending.id)).toEqual(before);
      const facts = await services.runner.run((tx) => tx.mintQuoteClaims.getFacts(ref));
      expect(facts.reservedAmount.isZero()).toBe(true);
    });

    it('chooses one v3 winner across runners even when the quote can fund both', async () => {
      await h.quote({ method, quote: quoteId, pubkey, amountPaid: 16, amountIssued: 3 });
      const first = await services.mint.prepare(ref, draw);
      const second = await services.mint.prepare(ref, draw);
      const results = await Promise.all(
        [first, second].map(({ id }) =>
          new RepositoryCoreTransactionRunner(h.repo).run((tx) =>
            tx.perform(beginMintExecution, { operationId: id, now: 2000 }),
          ),
        ),
      );
      expect(results.filter((result) => result.changed)).toHaveLength(1);
      expect(results.find((result) => !result.changed)?.operation.state).toBe('pending');
      const winner = results.find((result) => result.changed)!.operation;
      if (winner.state !== 'executing') throw new Error('Expected one reservation');
      expect(winner.startingAmountIssued?.equals(3)).toBe(true);
      expect(
        (await services.runner.run((tx) => tx.mintQuoteClaims.getFacts(ref))).reservedAmount.equals(
          draw,
        ),
      ).toBe(true);
    });

    it.each([0, 5])(
      'waits for a Quote Observation after local v3 finalization at issued=%d without polling during claim',
      async (issued) => {
        await h.quote({ method, quote: quoteId, pubkey, amountPaid: 16, amountIssued: issued });
        const first = await services.mint.prepare(ref, draw);
        const second = await services.mint.prepare(ref, draw);
        expect((await services.mint.execute(first.id)).state).toBe('finalized');
        const start = h.mint.requests.length;
        await services.mint.claimMintQuote(mintUrl, method, quoteId, { autoClaimRemaining: false });
        expect(h.mint.requests.slice(start)).toEqual([]);
        expect(await reserve(second.id)).toMatchObject({
          changed: false,
          operation: { state: 'pending' },
        });
        await services.quoteLifecycle.refreshMintQuote(mintUrl, method, quoteId);
        const result = await services.mint.execute(second.id);
        if (result.state !== 'finalized') throw new Error('Expected a new draw after observation');
        expect(result.startingAmountIssued?.equals(issued + 4)).toBe(true);
      },
    );

    it.each(['v3', 'legacy', 'batch'] as const)(
      'waits when an executing %s sibling holds the position',
      async (sibling) => {
        await h.quote({ method, quote: quoteId, pubkey, amountPaid: 16, amountIssued: 3 });
        if (sibling === 'batch') {
          await h.quote({ method, quote: 'other', pubkey, amountPaid: 4 });
          await services.runner.run((tx) =>
            tx.perform(admitBatchMint, {
              mintUrl,
              method,
              unit: 'sat',
              operationId: 'batch',
              activeKeys: v3Keys,
              seed: v3Seed,
              members: [{ quoteId, amount: draw }, { quoteId: 'other' }],
              now: 1000,
            }),
          );
        } else {
          const held =
            sibling === 'v3' ? await services.mint.prepare(ref, draw) : await prepareLegacy();
          expect((await reserve(held.id)).operation.state).toBe('executing');
        }
        const next =
          sibling === 'legacy' ? await services.mint.prepare(ref, draw) : await prepareLegacy();
        expect(await reserve(next.id)).toMatchObject({
          changed: false,
          operation: { state: 'pending' },
        });
      },
    );
  });

  describe.each(['bolt11', 'bolt12', 'onchain'] as const)(
    '%s response reconciliation',
    (method) => {
      async function prepare() {
        await h.quote({ method, quote: quoteId, pubkey, amountPaid: 4, amount: 4 });
        return services.mint.prepare({ mintUrl, method, quoteId }, draw);
      }

      it('releases the reservation on a definitive 20007 retry and retains the original terms', async () => {
        const pending = await prepare();
        await reserve(pending.id);
        h.mint.mintRejections.push({ code: 20007 });
        await services.mint.recoverPendingOperations();
        const failed = await services.mint.getOperation(pending.id);
        if (failed?.state !== 'failed') throw new Error('Expected definitive rejection');
        expect(failed.outputData).toEqual(pending.outputData);
        expect(failed.startingAmountIssued?.toString()).toBe(method === 'bolt11' ? undefined : '0');
        const facts = await services.runner.run((tx) => tx.mintQuoteClaims.getFacts(pending));
        expect(facts.reservedAmount.isZero()).toBe(true);
      });

      it.each([20008, 10002, 11003, 20002])(
        'tries Restore after retry code %d and keeps an empty result unresolved',
        async (code) => {
          const pending = await prepare();
          await reserve(pending.id);
          h.mint.mintRejections.push({ code });
          const start = h.mint.requests.length;
          await services.mint.recoverPendingOperations();
          expect(h.mint.requests.slice(start).map(({ path }) => path)).toEqual([
            ...(method === 'bolt11' ? [] : ['/v1/restore']),
            `/v1/mint/quote/${method}/${quoteId}`,
            `/v1/mint/${method}`,
            '/v1/restore',
          ]);
          expect((await services.mint.getOperation(pending.id))?.state).toBe('executing');
          const facts = await services.runner.run((tx) => tx.mintQuoteClaims.getFacts(pending));
          expect(facts.reservedAmount.equals(draw)).toBe(true);
        },
      );

      it.each([10002, 11003, 20002])(
        'initial code %d attempts Restore without immediately resubmitting',
        async (code) => {
          const pending = await prepare();
          h.mint.mintRejections.push({ code });
          const start = h.mint.requests.length;
          await expect(services.mint.execute(pending.id)).rejects.toThrow();
          expect(h.mint.requests.slice(start).map(({ path }) => path)).toEqual([
            ...(method === 'bolt11' ? [] : [`/v1/mint/quote/${method}/${quoteId}`]),
            `/v1/mint/${method}`,
            '/v1/restore',
          ]);
          expect((await services.mint.getOperation(pending.id))?.state).toBe('executing');
        },
      );
    },
  );

  describe.each(['bolt12', 'onchain'] as const)('%s', (method) => {
    const ref = { mintUrl, method, quoteId };
    const watchSubmission = () =>
      spyOn(Wallet.prototype, method === 'bolt12' ? 'mintProofsBolt12' : 'mintProofsOnchain');
    const requests = () =>
      h.mint.requests
        .filter(({ path }) => path === `/v1/mint/${method}`)
        .map(
          ({ body }) =>
            body as {
              quote: string;
              signature: string;
              outputs: { id: string; amount: number; B_: string }[];
            },
        );

    it.each(['concurrent', 'sequential'] as const)(
      'settles both %s legacy draws when the first moves issuance from 3 to 7',
      async (timing) => {
        const quote = await h.quote({
          method,
          quote: quoteId,
          pubkey,
          amountPaid: 12,
          amountIssued: 3,
        });
        const first = await h.coco.ops.mint.prepare({ quote: ref, amount: 4 });
        const second = await h.coco.ops.mint.prepare({ quote: ref, amount: 4 });
        if (timing === 'concurrent') {
          const reservations = await Promise.all([reserve(first.id), reserve(second.id)]);
          for (const { operation } of reservations) {
            if (operation.state !== 'executing') throw new Error('Expected a legacy reservation');
            expect(operation.startingAmountIssued?.equals(3)).toBe(true);
          }
          const facts = await services.runner.run((tx) => tx.mintQuoteClaims.getFacts(ref));
          expect(facts.reservedAmount.equals(8)).toBe(true);
        }

        expect((await services.mint.execute(first.id)).state).toBe('finalized');
        expect(quote.amountIssued).toBe(7);
        const start = h.mint.requests.length;
        const submit = watchSubmission();
        try {
          const result = await services.mint.execute(second.id);
          if (result.state !== 'finalized') throw new Error('Expected the second draw to finalize');
          expect(result.startingAmountIssued?.equals(3)).toBe(true);
          expect(submit).toHaveBeenCalledTimes(1);
          expect(submit.mock.calls[0]![1].amount_issued.equals(3)).toBe(true);
        } finally {
          submit.mockRestore();
        }
        expect(h.mint.requests.slice(start).map(({ path }) => path)).toEqual([
          ...(timing === 'concurrent' ? ['/v1/restore'] : []),
          `/v1/mint/quote/${method}/${quoteId}`,
          `/v1/mint/${method}`,
        ]);
        expect(quote.amountIssued).toBe(11);
        const proofs = await h.repo.proofRepository.getAllReadyProofs();
        expect(proofs.map((p) => p.createdByOperationId).sort()).toEqual(
          [first.id, second.id].sort(),
        );
        expect(proofs.every((p) => p.id === h.mint.keysetId() && p.amount.equals(draw))).toBe(true);
      },
    );

    it.each([10002, 11003, 20006] as const)(
      'retries a lost legacy draw after a top-up with its original SDK position and restores once after %d',
      async (code) => {
        h.mint.duplicateOutputCode = code;
        if (code === 20006) h.mint.quoteSignatureFormat = 'legacy';
        const quote = await h.quote({
          method,
          quote: quoteId,
          pubkey,
          amountPaid: 8,
          amountIssued: 3,
        });
        const pending = await h.coco.ops.mint.prepare({ quote: ref, amount: 4 });
        h.mint.droppedMintResponses = 1;
        h.mint.restoreBehavior = 'unavailable';
        await expect(services.mint.execute(pending.id)).rejects.toThrow();
        expect(quote.amountIssued).toBe(7);
        await restartSession();
        quote.amountPaid += 4;
        h.mint.restoreBehavior = 'all';
        let restores = 0;
        h.mint.restoreResponse = (response) =>
          ++restores === 1 ? { outputs: [], signatures: [] } : response;
        const submit = watchSubmission();
        try {
          await services.mint.recoverPendingOperations();
          expect((await services.mint.getOperation(pending.id))?.state).toBe('finalized');
          await services.mint.recoverPendingOperations();
          expect(submit).toHaveBeenCalledTimes(1);
          expect(submit.mock.calls[0]![1].amount_issued.equals(3)).toBe(true);
          await expect(submit.mock.results[0]!.value).rejects.toMatchObject({ code });
        } finally {
          submit.mockRestore();
        }
        // Older mints require the SDK's legacy NUT-20 signature fallback on both attempts.
        const attempts = requests();
        expect(attempts).toHaveLength(code === 20006 ? 4 : 2);
        for (const retry of attempts.slice(1)) expect(retry.outputs).toEqual(attempts[0]!.outputs);
        expect(restores).toBe(2);
        expect(quote.amountIssued).toBe(7);
        const result = await services.mint.getOperation(pending.id);
        if (result?.state !== 'finalized') throw new Error('Expected restored legacy issuance');
        expect(result.startingAmountIssued?.equals(3)).toBe(true);
        const proofs = await h.repo.proofRepository.getAllReadyProofs();
        expect(proofs.map((p) => p.createdByOperationId)).toEqual([pending.id]);
      },
    );

    it('keeps a legacy draw reserved when 20006 is followed by an empty Restore', async () => {
      const quote = await h.quote({
        method,
        quote: quoteId,
        pubkey,
        amountPaid: 12,
        amountIssued: 3,
      });
      const pending = await h.coco.ops.mint.prepare({ quote: ref, amount: 4 });
      await reserve(pending.id);
      quote.amountIssued = 7;
      h.mint.mintRejections.push({ code: 20006 });
      const start = h.mint.requests.length;
      await services.mint.recoverPendingOperations();
      expect(h.mint.requests.slice(start).map(({ path }) => path)).toEqual([
        '/v1/restore',
        `/v1/mint/quote/${method}/${quoteId}`,
        `/v1/mint/${method}`,
        '/v1/restore',
      ]);
      const facts = await services.runner.run((tx) => tx.mintQuoteClaims.getFacts(ref));
      expect(facts.reservedAmount.equals(draw)).toBe(true);
      expect((await services.mint.getOperation(pending.id))?.state).toBe('executing');
    });

    it('signs the published NUT-00 partial draw even when the execution check is stale', async () => {
      // The vector publishes the blinded point only. Stop at the wire and use fully
      // deterministic Wallet outputs in the separate unblinding and recovery test.
      const B_ =
        'b42a0bcc39598db1dca617aeea6bc367f2566636826dc961a54faae15b3b8d10afc1cb0206e70ab3b0e12c2b9478cd55';
      await restartSession(
        makeOutputDataCreator({
          createDeterministicData: (value, seed, counter, keyset) => {
            const output = OutputData.createSingleDeterministicData(
              value,
              seed,
              counter,
              keyset.id,
            );
            output.blindedMessage.B_ = B_;
            return [output];
          },
        }),
      );
      const quote = await h.quote({
        method,
        quote: quoteId,
        pubkey,
        amountPaid: 8,
        amountIssued: 3,
      });
      const pending = await services.mint.prepare(ref, draw);
      h.mint.quoteCheckResponse = (response) => {
        return { ...response, amount_paid: 4, amount_issued: 2 };
      };
      const start = h.mint.requests.length;
      h.mint.droppedMintResponses = 1;
      h.mint.restoreBehavior = 'none';
      await expect(services.mint.execute(pending.id)).rejects.toThrow();
      expect(h.mint.requests.slice(start, start + 2).map(({ path }) => path)).toEqual([
        `/v1/mint/quote/${method}/${quoteId}`,
        `/v1/mint/${method}`,
      ]);
      expect(requests()).toHaveLength(1);
      const body = requests()[0]!;
      expect(body.quote).toBe(quoteId);
      expect(body.outputs).toEqual([{ id: v3Id, amount: 4, B_ }]);
      const terms = (amount: number, issued: number) =>
        v3MintTranscript(body.quote, pubkey, amount, issued, body.outputs);
      const { transcript, digest, inputId, inputDigest } = terms(4, 3);
      expect(bytesToHex(transcript)).toBe(
        '12003e0100010402000f71756f74652d6d696e742d303030340300210292905560a6a511a13e383ee27e220aeffc85b7a7bc293e6935b1d3678d2098120400010321004b01000104020021022546ab0a2dee9f79510f4e20a4e3d9e894a97361047c594902573a7e64f9d701030020567b4ba980dd0c51c80919633b384c0764b30e5250c4a8b8e3957c9f4208cdee',
      );
      expect(bytesToHex(digest)).toBe(
        '90d943e1f02938e5d50a7ead9f04ec1a633bc207bf7976f54569632db62d8d4d',
      );
      expect(bytesToHex(inputId)).toBe(
        'c2e4168d079d7ccc6c9fc80c480e75a255282ec41e660afad42cf743c95f14e3',
      );
      expect(bytesToHex(inputDigest)).toBe(
        '7754960e452ae522213f1112c6eb5946b0bac278b0a307e38927d59531ed558e',
      );
      expect(schnorrVerifyDigest(body.signature, inputDigest, pubkey)).toBe(true);
      for (const changed of [terms(8, 3), terms(4, 0), terms(4, 7)])
        expect(schnorrVerifyDigest(body.signature, changed.inputDigest, pubkey)).toBe(false);
      expect(quote.amountIssued).toBe(7);
    });

    it('never draws again after a lost partial issuance and top-up, then restores exactly once', async () => {
      const quote = await h.quote({
        method,
        quote: quoteId,
        pubkey,
        amountPaid: 8,
        amountIssued: 3,
      });
      const pending = await services.mint.prepare(ref, draw);
      h.mint.droppedMintResponses = 1;
      // Interrupt immediate recovery too. The next session must observe the advance itself.
      h.mint.restoreBehavior = 'unavailable';
      await expect(services.mint.execute(pending.id)).rejects.toThrow();
      expect(quote.amountIssued).toBe(7);
      expect(requests()).toHaveLength(1);
      await restartSession();
      const before = await services.quoteLifecycle.getMintQuote(mintUrl, method, quoteId);
      expect(before?.amountIssued.equals(3)).toBe(true);
      h.mint.restoreBehavior = 'none';
      await services.mint.recoverPendingOperations();
      expect(
        (
          await services.quoteLifecycle.getMintQuote(mintUrl, method, quoteId)
        )?.amountIssued.toString(),
      ).toBe('7');

      quote.amountPaid += 4;
      await services.mint.recoverPendingOperations();
      expect(requests()).toHaveLength(1);
      const executing = await services.mint.getOperation(pending.id);
      if (executing?.state !== 'executing')
        throw new Error('Expected the reservation to remain executing');
      expect(executing.startingAmountIssued?.toString()).toBe('3');
      expect(executing.outputData).toEqual(pending.outputData);
      expect(
        (
          await services.quoteLifecycle.getMintQuote(mintUrl, method, quoteId)
        )?.amountPaid.toString(),
      ).toBe('12');
      expect(await h.repo.proofRepository.getAllReadyProofs()).toHaveLength(0);

      h.mint.restoreBehavior = 'all';
      await services.mint.recoverPendingOperations();
      await services.mint.recoverPendingOperations();
      expect(requests()).toHaveLength(1);
      const finalized = await services.mint.getOperation(pending.id);
      if (finalized?.state !== 'finalized') throw new Error('Expected restored issuance');
      expect(finalized.startingAmountIssued?.toString()).toBe('3');
      const proofs = await h.repo.proofRepository.getAllReadyProofs();
      expect(proofs).toHaveLength(1);
      const proof = proofs[0]!;
      expect(proof.createdByOperationId).toBe(pending.id);
      expect(proof.amount.equals(draw)).toBe(true);
      expect(bytesToHex(secp256k1.getPublicKey(hexToBytes(proof.spend_info!.k!)))).toBe(
        proof.secret,
      );
      expect(
        verifyUnblindedSignatureBls(
          pointFromHexG2(v3Keys.keys[4]),
          pointFromHexG1(proof.C),
          hexToBytes(proof.secret),
        ),
      ).toBe(true);
    });

    it('does not submit when the first check is already past the authorized position', async () => {
      const quote = await h.quote({
        method,
        quote: quoteId,
        pubkey,
        amountPaid: 12,
        amountIssued: 3,
      });
      const pending = await services.mint.prepare(ref, draw);
      quote.amountIssued = 7;
      let checks = 0;
      h.mint.quoteCheckResponse = (response) =>
        ++checks === 1 ? response : { ...response, amount_issued: 3 };
      await expect(services.mint.execute(pending.id)).rejects.toThrow();
      await services.mint.recoverPendingOperations();
      expect(requests()).toHaveLength(0);
      expect((await services.mint.getOperation(pending.id))?.state).toBe('executing');
      expect(
        (
          await services.quoteLifecycle.getMintQuote(mintUrl, method, quoteId)
        )?.amountIssued.toString(),
      ).toBe('7');
    });

    it('does not sign or observe a check attributed to a different payment method', async () => {
      await h.quote({ method, quote: quoteId, pubkey, amountPaid: 8, amountIssued: 3 });
      const pending = await services.mint.prepare(ref, draw);
      h.mint.quoteCheckResponse = (response) => ({
        ...response,
        amount_paid: 12,
        method: method === 'bolt12' ? 'onchain' : 'bolt12',
      });
      await expect(services.mint.execute(pending.id)).rejects.toThrow();
      expect(requests()).toHaveLength(0);
      expect(
        (
          await services.quoteLifecycle.getMintQuote(mintUrl, method, quoteId)
        )?.amountPaid.toString(),
      ).toBe('8');
    });

    it('can only restore a v3 draw missing its starting position, even when paid', async () => {
      const quote = await h.quote({
        method,
        quote: quoteId,
        pubkey,
        amountPaid: 8,
        amountIssued: 3,
      });
      const pending = await services.mint.prepare(ref, draw);
      await h.repo.mintOperationRepository.update({ ...pending, state: 'executing' });
      quote.amountPaid += 4;
      await services.mint.recoverPendingOperations();
      expect(requests()).toHaveLength(0);
      expect((await services.mint.getOperation(pending.id))?.state).toBe('executing');
      expect(
        (
          await services.quoteLifecycle.getMintQuote(mintUrl, method, quoteId)
        )?.amountPaid.toString(),
      ).toBe('12');
    });

    it('restores already issued v3 outputs even when the starting position is missing', async () => {
      await h.quote({ method, quote: quoteId, pubkey, amountPaid: 8, amountIssued: 3 });
      const pending = await services.mint.prepare(ref, draw);
      h.mint.droppedMintResponses = 1;
      h.mint.restoreBehavior = 'unavailable';
      await expect(services.mint.execute(pending.id)).rejects.toThrow();
      await h.repo.mintOperationRepository.update({ ...pending, state: 'executing' });
      await restartSession();
      h.mint.restoreBehavior = 'all';
      const start = h.mint.requests.length;
      await services.mint.recoverPendingOperations();
      expect(h.mint.requests.slice(start).map(({ path }) => path)).toEqual([
        '/v1/restore',
        '/v1/checkstate',
      ]);
      expect((await services.mint.getOperation(pending.id))?.state).toBe('finalized');
      expect(await h.repo.proofRepository.getAllReadyProofs()).toHaveLength(1);
    });

    it('can still recover a pre-upgrade legacy draw with no starting position', async () => {
      await h.quote({ method, quote: quoteId, pubkey, amountPaid: 8, amountIssued: 3 });
      const pending = await h.coco.ops.mint.prepare({ quote: ref, amount: 4 });
      await h.repo.mintOperationRepository.update({ ...pending, state: 'executing' });
      await services.mint.recoverPendingOperations();
      expect(requests()).toHaveLength(1);
      expect(requests()[0]!.outputs[0]!.id).toBe(h.mint.keysetId());
      expect((await services.mint.getOperation(pending.id))?.state).toBe('finalized');
    });

    it('never retries from a regressed observation even when it matches the original position', async () => {
      const quote = await h.quote({
        method,
        quote: quoteId,
        pubkey,
        amountPaid: 12,
        amountIssued: 3,
      });
      const pending = await services.mint.prepare(ref, draw);
      await reserve(pending.id);
      quote.amountIssued = 7;
      await services.quoteLifecycle.refreshMintQuote(mintUrl, method, quoteId);
      for (const issued of [2, 3]) {
        h.mint.quoteCheckResponse = (response) => ({ ...response, amount_issued: issued });
        await services.mint.recoverPendingOperations();
        expect(requests()).toHaveLength(0);
      }
      expect((await services.mint.getOperation(pending.id))?.state).toBe('executing');
    });

    it.each([0, 3])(
      're-signs exactly the same ordered outputs after restart at issued=%d',
      async (issued) => {
        const quote = await h.quote({
          method,
          quote: quoteId,
          pubkey,
          amountPaid: 12,
          amountIssued: issued,
        });
        const pending = await services.mint.prepare(ref, Amount.from(7));
        expect(pending).not.toHaveProperty('startingAmountIssued');
        h.mint.mintRejections.push({ code: 20001 });
        h.mint.restoreBehavior = 'unavailable';
        await expect(services.mint.execute(pending.id)).rejects.toThrow();
        expect(requests()).toHaveLength(1);
        if (database) {
          expect(
            database
              .query('SELECT startingAmountIssued FROM coco_cashu_mint_operations WHERE id = ?')
              .get(pending.id),
          ).toEqual({ startingAmountIssued: String(issued) });
        }
        await restartSession();
        const stored = await services.mint.getOperation(pending.id);
        if (stored?.state !== 'executing') throw new Error('Expected interrupted execution');
        expect(stored.startingAmountIssued?.equals(issued)).toBe(true);
        h.mint.restoreBehavior = 'all';
        await services.mint.recoverPendingOperations();
        expect(requests()).toHaveLength(2);
        const expected = pending.outputData.keep.map(({ blindedMessage: output }) => ({
          ...output,
          amount: Number(output.amount),
        }));
        expect(expected).toHaveLength(3);
        for (const body of requests()) {
          expect(body.outputs).toEqual(expected);
          const valid = v3MintTranscript(quoteId, pubkey, 7, issued, expected);
          const reordered = v3MintTranscript(quoteId, pubkey, 7, issued, [...expected].reverse());
          expect(schnorrVerifyDigest(body.signature, valid.inputDigest, pubkey)).toBe(true);
          expect(schnorrVerifyDigest(body.signature, reordered.inputDigest, pubkey)).toBe(false);
        }
        expect(quote.amountIssued).toBe(issued + 7);
        expect((await services.mint.getOperation(pending.id))?.state).toBe('finalized');
      },
    );

    it('recovers the first issuance if a 20008 retry races with Restore visibility', async () => {
      await h.quote({ method, quote: quoteId, pubkey, amountPaid: 8, amountIssued: 3 });
      const pending = await services.mint.prepare(ref, draw);
      h.mint.restoreBehavior = 'unavailable';
      h.mint.droppedMintResponses = 1;
      await expect(services.mint.execute(pending.id)).rejects.toThrow();
      h.mint.restoreBehavior = 'all';
      let restores = 0;
      h.mint.restoreResponse = (response) =>
        ++restores === 1 ? { outputs: [], signatures: [] } : response;
      // The check still sees 3 issued. The issuing mint now verifies against 7.
      h.mint.quoteCheckResponse = (response) => ({ ...response, amount_issued: 3 });
      await services.mint.recoverPendingOperations();
      expect(requests()).toHaveLength(2);
      expect(restores).toBe(2);
      expect((await services.mint.getOperation(pending.id))?.state).toBe('finalized');
      expect(await h.repo.proofRepository.getAllReadyProofs()).toHaveLength(1);
    });
  });
});
