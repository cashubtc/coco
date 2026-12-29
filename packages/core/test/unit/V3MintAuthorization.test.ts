import {
  Amount,
  OutputData,
  Wallet,
  type OutputDataCreator,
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
import { createBatchMintHarness, foreignKey } from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';
import { outputKeysetServices } from '../fixtures/OutputKeysetHarness.ts';
import { v3MintTranscript } from '../fixtures/V3MintTranscript.ts';

// Public NUT-00 partial mint vector (NUT-02 v3 vector 1):
// https://github.com/cashubtc/nuts/blob/91c7cde16c5dbd16b5aff9251be5b5924f8838c3/tests/00-tests.md#L286-L301
const mintUrl = 'https://mint.test';
const quoteId = 'quote-mint-0004';
const pubkey = '0292905560a6a511a13e383ee27e220aeffc85b7a7bc293e6935b1d3678d209812';
const secretKey = hexToBytes('8140af6b627ddf38f9148c7266dca12d396de9266859648df699727c5b205a99');
const mintKey = (n: number) => hexToBytes(n.toString(16).padStart(64, '0'));
const keys = {
  keysetId: v3Id,
  pubKeys: deserializeMintKeys(v3Keys.keys),
  privKeys: { 1: mintKey(7), 2: mintKey(13), 4: mintKey(29), 8: mintKey(71) },
};
const draw = Amount.from(4);

type Method = 'bolt11' | 'bolt12' | 'onchain';
type MintBody = {
  quote: string;
  signature: string;
  outputs: { id: string; amount: number; B_: string }[];
};

async function createV3Context(adapter: 'memory' | 'sqlite') {
  const dir = adapter === 'sqlite' ? mkdtempSync(join(tmpdir(), 'coco-mint-')) : undefined;
  const openDb = () => (dir ? new Database(join(dir, 'wallet.sqlite')) : undefined);
  const toRepos = (db: Database) =>
    new SqlStorageRepositories({ database: new SqliteDb({ database: db }) });
  const db = openDb();
  const repo = db ? toRepos(db) : new MemoryRepositories();
  const mint = new FakeBatchMint(mintUrl);
  mint.nut20 = false;
  mint.install();
  const h = await createBatchMintHarness({ repo, mint, seed: v3Seed });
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

  let sessionDb: Database | undefined;
  let services!: ReturnType<typeof outputKeysetServices>;

  // Load the real Wallet directly from test keysets below the five public admission gates.
  async function startSession(creator?: OutputDataCreator) {
    sessionDb = openDb();
    const activeRepo = sessionDb ? toRepos(sessionDb) : h.repo;
    await activeRepo.init();
    services = outputKeysetServices(activeRepo, v3Seed, creator);
    const wallet = await services.wallet.getWallet(mintUrl, 'sat');
    const { mintInfo } = await activeRepo.mintRepository.getMintByUrl(mintUrl);
    const keysets = await activeRepo.keysetRepository.getKeysetsByMintUrl(mintUrl);
    wallet.loadMintFromCache(mintInfo, { mintUrl, keysets: keysets.map(toCachedKeyset) });
  }

  async function restartSession(creator?: OutputDataCreator) {
    await services.mintSwap.dispose();
    sessionDb?.close();
    await startSession(creator);
  }

  await startSession();

  const addQuote = (method: Method, amountPaid: number, amountIssued = 0, id = quoteId) =>
    h.quote({
      method,
      quote: id,
      pubkey,
      amountPaid,
      amountIssued,
      ...(method === 'bolt11' ? { amount: amountPaid } : {}),
    });

  return {
    h,
    db,
    get services() {
      return services;
    },
    restartSession,
    addQuote,
    prepare: (method: Method, amount = draw, id = quoteId) =>
      services.mint.prepare({ mintUrl, method, quoteId: id }, amount),
    prepareLegacy: (method: 'bolt12' | 'onchain' = 'onchain', id = quoteId) =>
      h.coco.ops.mint.prepare({ quote: { mintUrl, method, quoteId: id }, amount: 4 }),
    storedQuote: (method: Method, id = quoteId) =>
      services.quoteLifecycle.getMintQuote(mintUrl, method, id),
    reserve: (operationId: string) =>
      services.runner.run((tx) =>
        tx.perform(beginMintExecution, {
          operationId,
          now: 2000,
          finalizedBeforeCheck: Amount.zero(),
        }),
      ),
    requests: (method: Method) =>
      h.mint.requests
        .filter(({ path }) => path === `/v1/mint/${method}`)
        .map(({ body }) => body as MintBody),
    async dispose() {
      await services.mintSwap.dispose();
      await h.dispose();
      h.uninstall();
      sessionDb?.close();
      db?.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe.each(['memory', 'sqlite'] as const)(
  'Individual v3 Mint persistence & concurrency (%s)',
  (adapter) => {
    let ctx: Awaited<ReturnType<typeof createV3Context>>;
    beforeEach(async () => {
      ctx = await createV3Context(adapter);
    });
    afterEach(async () => {
      await ctx.dispose();
    });

    it('rolls back startingAmountIssued and reservation together on abort', async () => {
      await ctx.addQuote('onchain', 8, 3);
      const pending = await ctx.prepare('onchain');
      const before = await ctx.services.mint.getOperation(pending.id);
      await expect(
        ctx.services.runner.run(async (tx) => {
          const { operation } = await tx.perform(beginMintExecution, {
            operationId: pending.id,
            finalizedBeforeCheck: Amount.zero(),
            now: 2000,
          });
          if (operation.state !== 'executing' || !operation.startingAmountIssued?.equals(3))
            throw new Error('Expected authorized draw');
          throw new Error('Abort reservation');
        }),
      ).rejects.toThrow('Abort reservation');
      expect(await ctx.services.mint.getOperation(pending.id)).toEqual(before);
      const facts = await ctx.services.runner.run((tx) =>
        tx.mintQuoteClaims.getFacts({ mintUrl, method: 'onchain', quoteId }),
      );
      expect(facts.reservedAmount.isZero()).toBe(true);
    });

    it('chooses one v3 winner across concurrent runners even when funded for both', async () => {
      await ctx.addQuote('onchain', 16, 3);
      const [first, second] = [await ctx.prepare('onchain'), await ctx.prepare('onchain')];
      const results = await Promise.all(
        [first, second].map(({ id }) =>
          new RepositoryCoreTransactionRunner(ctx.h.repo).run((tx) =>
            tx.perform(beginMintExecution, {
              operationId: id,
              now: 2000,
              finalizedBeforeCheck: Amount.zero(),
            }),
          ),
        ),
      );
      expect(results.filter((r) => r.changed)).toHaveLength(1);
      expect(results.find((r) => !r.changed)?.operation.state).toBe('pending');
      const winner = results.find((r) => r.changed)!.operation;
      expect(winner.state === 'executing' && winner.startingAmountIssued?.equals(3)).toBe(true);
    });

    it('uses the post-batch position even when earlier remote issuance exceeds local issuance', async () => {
      const method = 'onchain';
      const quote = await ctx.addQuote(method, 20, 10);
      await ctx.addQuote(method, 4, 0, 'other');
      const batch = await ctx.h.coco.ops.mint.batch.execute({
        mintUrl,
        method,
        members: [{ quoteId, amount: 4 }, { quoteId: 'other' }],
      });
      expect(batch.state).toBe('finalized');
      expect(quote.amountIssued).toBe(14);
      expect((await ctx.storedQuote(method))?.amountIssued.equals(10)).toBe(true);

      const pending = await ctx.prepare(method);
      const start = ctx.h.mint.requests.length;
      const result = await ctx.services.mint.execute(pending.id);
      expect(result.state === 'finalized' && result.startingAmountIssued?.equals(14)).toBe(true);
      expect((await ctx.storedQuote(method))?.amountIssued.equals(14)).toBe(true);
      expect(ctx.h.mint.requests.slice(start).map((r) => r.path)).toEqual([
        `/v1/mint/quote/${method}/${quoteId}`,
        `/v1/mint/${method}`,
      ]);
    });

    it('leaves the v3 draw pending when a sibling settles during its quote check', async () => {
      const method = 'onchain';
      await ctx.addQuote(method, 20, 10);
      const sibling = await ctx.prepareLegacy(method);
      const pending = await ctx.prepare(method);
      ctx.h.mint.quoteCheckResponse = async (snapshot) => {
        ctx.h.mint.quoteCheckResponse = undefined;
        await ctx.h.coco.ops.mint.execute(sibling.id);
        return snapshot;
      };
      expect((await ctx.services.mint.execute(pending.id)).state).toBe('pending');
      expect(ctx.requests(method)).toHaveLength(1);
      const result = await ctx.services.mint.execute(pending.id);
      expect(result.state === 'finalized' && result.startingAmountIssued?.equals(14)).toBe(true);
    });

    describe.each(['bolt12', 'onchain'] as const)('%s', (method) => {
      it('never signs from 7 after lost partial issuance and top-up, then restores once', async () => {
        const quote = await ctx.addQuote(method, 8, 3);
        const pending = await ctx.prepare(method);
        ctx.h.mint.droppedMintResponses = 1;
        ctx.h.mint.restoreBehavior = 'unavailable';
        await expect(ctx.services.mint.execute(pending.id)).rejects.toThrow();
        expect(quote.amountIssued).toBe(7);
        expect(ctx.requests(method)).toHaveLength(1);

        await ctx.restartSession();
        expect((await ctx.storedQuote(method))?.amountIssued.toString()).toBe('3');
        ctx.h.mint.restoreBehavior = 'none';
        await ctx.services.mint.recoverPendingOperations();
        expect((await ctx.storedQuote(method))?.amountIssued.toString()).toBe('7');

        quote.amountPaid += 4;
        await ctx.services.mint.recoverPendingOperations();
        // Even a later check matching the original position cannot undo the observation of 7.
        ctx.h.mint.quoteCheckResponse = (r) => ({ ...r, amount_issued: 3 });
        await ctx.services.mint.recoverPendingOperations();
        expect(ctx.requests(method)).toHaveLength(1);
        const executing = await ctx.services.mint.getOperation(pending.id);
        expect(executing?.state === 'executing' && executing.startingAmountIssued?.toString()).toBe(
          '3',
        );
        expect(await ctx.h.repo.proofRepository.getAllReadyProofs()).toHaveLength(0);

        ctx.h.mint.restoreBehavior = 'all';
        await ctx.services.mint.recoverPendingOperations();
        await ctx.services.mint.recoverPendingOperations();
        expect(ctx.requests(method)).toHaveLength(1);
        const finalized = await ctx.services.mint.getOperation(pending.id);
        expect(finalized?.state === 'finalized' && finalized.startingAmountIssued?.toString()).toBe(
          '3',
        );
        const [proof] = await ctx.h.repo.proofRepository.getAllReadyProofs();
        expect(proof?.createdByOperationId).toBe(pending.id);
        expect(proof?.amount.equals(draw)).toBe(true);
        expect(bytesToHex(secp256k1.getPublicKey(hexToBytes(proof!.spend_info!.k!)))).toBe(
          proof!.secret,
        );
        expect(
          verifyUnblindedSignatureBls(
            pointFromHexG2(v3Keys.keys[4]),
            pointFromHexG1(proof!.C),
            hexToBytes(proof!.secret),
          ),
        ).toBe(true);
      });

      it.each([0, 3])(
        're-signs exact ordered outputs after restart at issued=%d',
        async (issued) => {
          const quote = await ctx.addQuote(method, 12, issued);
          const pending = await ctx.prepare(method, Amount.from(7));
          expect(pending).not.toHaveProperty('startingAmountIssued');
          ctx.h.mint.mintRejections.push({ code: 20001 });
          ctx.h.mint.restoreBehavior = 'unavailable';
          await expect(ctx.services.mint.execute(pending.id)).rejects.toThrow();
          if (ctx.db) {
            expect(
              ctx.db
                .query('SELECT startingAmountIssued FROM coco_cashu_mint_operations WHERE id = ?')
                .get(pending.id),
            ).toEqual({ startingAmountIssued: String(issued) });
          }

          await ctx.restartSession();
          const stored = await ctx.services.mint.getOperation(pending.id);
          expect(stored?.state === 'executing' && stored.startingAmountIssued?.equals(issued)).toBe(
            true,
          );
          ctx.h.mint.restoreBehavior = 'all';
          await ctx.services.mint.recoverPendingOperations();
          expect(ctx.requests(method)).toHaveLength(2);
          const expected = pending.outputData.keep.map(({ blindedMessage: o }) => ({
            ...o,
            amount: Number(o.amount),
          }));
          expect(expected).toHaveLength(3);
          for (const body of ctx.requests(method)) {
            expect(body.outputs).toEqual(expected);
            const valid = v3MintTranscript(quoteId, pubkey, 7, issued, expected);
            const reordered = v3MintTranscript(quoteId, pubkey, 7, issued, [...expected].reverse());
            expect(schnorrVerifyDigest(body.signature, valid.inputDigest, pubkey)).toBe(true);
            expect(schnorrVerifyDigest(body.signature, reordered.inputDigest, pubkey)).toBe(false);
          }
          expect(quote.amountIssued).toBe(issued + 7);
          expect((await ctx.services.mint.getOperation(pending.id))?.state).toBe('finalized');
        },
      );
    });
  },
);

describe('Individual v3 Mint protocol & policy rules', () => {
  let ctx: Awaited<ReturnType<typeof createV3Context>>;
  beforeEach(async () => {
    ctx = await createV3Context('memory');
  });
  afterEach(async () => {
    await ctx.dispose();
  });

  describe('BOLT11 quote locking without advertised NUT-20', () => {
    const purpose = 'nut20_mint_quote';
    const quoteReqs = () =>
      ctx.h.mint.requests.filter(({ path }) => path === '/v1/mint/quote/bolt11');
    const create = (options: { locked?: boolean; ownedPubkey?: string } = {}) =>
      ctx.services.quoteLifecycle.createMintQuote(mintUrl, 'bolt11', {
        amount: { amount: draw, unit: 'sat' },
        ...options,
      });
    const retire = async (id: string) => {
      await ctx.h.repo.keysetRepository.updateKeyset({
        mintUrl,
        id,
        unit: 'sat',
        active: false,
        feePpk: 0,
      });
      await ctx.restartSession();
    };

    it('falls back to legacy C0 lock policy when v3 has retired', async () => {
      await retire(v3Id);
      expect((await create()).pubkey).toBeFalsy();
      await expect(create({ locked: true })).rejects.toBeInstanceOf(ProofValidationError);
      await expect(create({ ownedPubkey: pubkey })).rejects.toBeInstanceOf(ProofValidationError);
      expect(quoteReqs()).toHaveLength(1);
      expect(await ctx.h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBeNull();
    });

    it.each(['mixed', 'v3-only'])(
      'persists fresh locks for %s quotes and checks ownership',
      async (kind) => {
        if (kind === 'v3-only') await retire(ctx.h.mint.keysetId());
        const persisted: (string | undefined)[] = [];
        ctx.h.mint.createQuoteResponse = async (quote) => {
          persisted.push(
            (await ctx.h.repo.keyRingRepository.getPersistedKeyPair(String(quote.pubkey), purpose))
              ?.publicKeyHex,
          );
          return Response.json(quote);
        };
        const first = await create();
        const second = await create({ locked: true });
        const owned = await create({ ownedPubkey: pubkey });
        expect(first.pubkey).toBeTruthy();
        expect(second.pubkey).not.toBe(first.pubkey);
        expect(persisted).toEqual([first.pubkey, second.pubkey, pubkey]);
        await expect(create({ ownedPubkey: foreignKey.publicKeyHex })).rejects.toBeInstanceOf(
          MintQuoteKeyError,
        );
        expect(quoteReqs()).toHaveLength(3);

        ctx.h.mint.quotes.get(first.quoteId)!.amountPaid = 4;
        await ctx.services.quoteLifecycle.refreshMintQuote(mintUrl, 'bolt11', first.quoteId);
        const pending = await ctx.services.mint.prepare(first, draw);
        expect(pending.outputData.keep[0]!.blindedMessage.id).toBe(v3Id);
        const result = await ctx.services.mint.execute(pending.id);
        expect(result.state).toBe('finalized');
        expect(result).not.toHaveProperty('startingAmountIssued');
      },
    );

    it('rejects unlocked v3-only opt-out pre-payment and allows mixed legacy-only opt-out', async () => {
      const mixed = await create({ locked: false });
      expect(quoteReqs()[0]!.body).toEqual({ amount: 4, unit: 'sat' });
      ctx.h.mint.quotes.get(mixed.quoteId)!.amountPaid = 4;
      await ctx.services.quoteLifecycle.refreshMintQuote(mintUrl, 'bolt11', mixed.quoteId);
      const pending = await ctx.services.mint.prepare(mixed, draw);
      expect(pending.outputData.keep[0]!.blindedMessage.id).toBe(ctx.h.mint.keysetId());
      expect((await ctx.services.mint.execute(pending.id)).state).toBe('finalized');

      await retire(ctx.h.mint.keysetId());
      await expect(create({ locked: false, ownedPubkey: pubkey })).rejects.toBeInstanceOf(
        MintQuoteValidationError,
      );
      await expect(create({ locked: false })).rejects.toBeInstanceOf(ProofValidationError);
      expect(quoteReqs()).toHaveLength(1);
      expect(await ctx.h.repo.keyRingRepository.getLastAllocatedIndex(purpose)).toBeNull();
    });

    it('propagates a remote 20009 without retrying or persisting an unlocked quote', async () => {
      ctx.h.mint.createQuoteResponse = () =>
        Response.json({ code: 20009, detail: 'quote lock required' }, { status: 400 });
      await expect(create({ locked: false })).rejects.toMatchObject({ code: 20009 });
      expect(quoteReqs()).toHaveLength(1);
      expect(await ctx.services.quoteLifecycle.getPendingMintQuotes()).toEqual([]);
    });
  });

  describe('published NUT-00 partial mint vector', () => {
    it.each(['bolt12', 'onchain'] as const)(
      'signs the published %s partial draw even when the execution check is stale',
      async (method) => {
        const B_ =
          'b42a0bcc39598db1dca617aeea6bc367f2566636826dc961a54faae15b3b8d10afc1cb0206e70ab3b0e12c2b9478cd55';
        await ctx.restartSession(
          makeOutputDataCreator({
            createDeterministicData: (value, seed, counter, keyset) => {
              const out = OutputData.createSingleDeterministicData(value, seed, counter, keyset.id);
              out.blindedMessage.B_ = B_;
              return [out];
            },
          }),
        );
        const quote = await ctx.addQuote(method, 8, 3);
        const pending = await ctx.prepare(method);
        ctx.h.mint.quoteCheckResponse = (r) => ({ ...r, amount_paid: 4, amount_issued: 2 });
        ctx.h.mint.droppedMintResponses = 1;
        ctx.h.mint.restoreBehavior = 'none';
        await expect(ctx.services.mint.execute(pending.id)).rejects.toThrow();
        const [body] = ctx.requests(method);
        expect(body).toMatchObject({ quote: quoteId, outputs: [{ id: v3Id, amount: 4, B_ }] });
        const terms = (amt: number, issued: number) =>
          v3MintTranscript(body!.quote, pubkey, amt, issued, body!.outputs);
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
        expect(schnorrVerifyDigest(body!.signature, inputDigest, pubkey)).toBe(true);
        for (const changed of [terms(8, 3), terms(4, 0), terms(4, 7)])
          expect(schnorrVerifyDigest(body!.signature, changed.inputDigest, pubkey)).toBe(false);
        expect(quote.amountIssued).toBe(7);
      },
    );
  });

  describe('reusable reservation & recovery guards', () => {
    const method = 'onchain';

    it.each(['v3', 'legacy', 'batch'] as const)(
      'waits when an executing %s sibling holds the position',
      async (sibling) => {
        await ctx.addQuote(method, 16, 3);
        if (sibling === 'batch') {
          await ctx.addQuote(method, 4, 0, 'other');
          await ctx.services.runner.run((tx) =>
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
            sibling === 'v3' ? await ctx.prepare(method) : await ctx.prepareLegacy(method);
          expect((await ctx.reserve(held.id)).operation.state).toBe('executing');
        }
        const next =
          sibling === 'legacy' ? await ctx.prepare(method) : await ctx.prepareLegacy(method);
        expect(await ctx.reserve(next.id)).toMatchObject({
          changed: false,
          operation: { state: 'pending' },
        });
      },
    );

    it.each(['bolt11', 'onchain'] as const)(
      '%s tries Restore on initial duplicate and retry conflict codes without releasing reservation',
      async (m) => {
        for (const [phase, codes] of [
          ['initial', [10002, 11003, 20002]],
          ['retry', [20008, 10002, 11003, 20002]],
        ] as const) {
          for (const code of codes) {
            const qid = `${m}-${phase}-${code}`;
            await ctx.addQuote(m, 4, 0, qid);
            const pending = await ctx.prepare(m, draw, qid);
            ctx.h.mint.mintRejections.push({ code });
            const start = ctx.h.mint.requests.length;
            if (phase === 'initial') {
              await expect(ctx.services.mint.execute(pending.id)).rejects.toThrow();
              expect(ctx.h.mint.requests.slice(start).map(({ path }) => path)).toEqual([
                ...(m === 'bolt11' ? [] : [`/v1/mint/quote/${m}/${qid}`]),
                `/v1/mint/${m}`,
                '/v1/restore',
              ]);
            } else {
              const { operation } = await ctx.reserve(pending.id);
              if (operation.state !== 'executing') throw new Error('Expected executing operation');
              await ctx.services.mint.recoverExecutingOperation(operation);
              expect(ctx.h.mint.requests.slice(start).map(({ path }) => path)).toEqual([
                ...(m === 'bolt11' ? [] : ['/v1/restore']),
                `/v1/mint/quote/${m}/${qid}`,
                `/v1/mint/${m}`,
                '/v1/restore',
              ]);
            }
            expect((await ctx.services.mint.getOperation(pending.id))?.state).toBe('executing');
          }
        }
      },
    );

    it('does not reserve from cached accounting after a contradictory quote check', async () => {
      await ctx.addQuote(method, 12, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.quoteCheckResponse = (r) => ({ ...r, amount_paid: 2, amount_issued: 3 });
      expect((await ctx.services.mint.execute(pending.id)).state).toBe('pending');
      expect(ctx.requests(method)).toHaveLength(0);
    });

    it('keeps the operation unreserved if the preflight quote check fails', async () => {
      await ctx.addQuote(method, 12, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.quoteCheckBehavior = 'unavailable';
      await expect(ctx.services.mint.execute(pending.id)).rejects.toThrow();
      expect(await ctx.services.mint.getOperation(pending.id)).toEqual(pending);
      expect(ctx.requests(method)).toHaveLength(0);
    });

    it.each(['bolt12', 'onchain'] as const)(
      'releases an initial %s 20008 without replay and permits a new draw',
      async (m) => {
        const quote = await ctx.addQuote(m, 12, 3);
        const pending = await ctx.prepare(m);
        // Another client draws after the GET. The mint verifies our signature against 7.
        ctx.h.mint.quoteCheckResponse = (snapshot) => {
          quote.amountIssued = 7;
          return snapshot;
        };
        const start = ctx.h.mint.requests.length;
        const failed = await ctx.services.mint.execute(pending.id);
        expect(failed).toMatchObject({
          state: 'failed',
          terminalFailure: { code: '20008', retryable: false },
        });
        expect(await ctx.services.mint.execute(pending.id)).toEqual(failed);
        expect(ctx.h.mint.requests.slice(start).map((r) => r.path)).toEqual([
          `/v1/mint/quote/${m}/${quoteId}`,
          `/v1/mint/${m}`,
        ]);
        const next = await ctx.prepare(m);
        const result = await ctx.services.mint.execute(next.id);
        expect(result.state === 'finalized' && result.startingAmountIssued?.equals(7)).toBe(true);
        expect(ctx.requests(m)[1]!.outputs).not.toEqual(ctx.requests(m)[0]!.outputs);
      },
    );

    it('stops automatic claiming after 20008 even if the quote has a remainder', async () => {
      await ctx.addQuote(method, 12, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.mintRejections.push({ code: 20008 });
      const claims = await ctx.services.mint.claimMintQuote(mintUrl, method, quoteId);
      expect(claims.map(({ id, state }) => ({ id, state }))).toEqual([
        { id: pending.id, state: 'failed' },
      ]);
      expect(ctx.requests(method)).toHaveLength(1);
    });

    it('fails closed on a v3 draw missing startingAmountIssued until Restore finds proofs', async () => {
      const quote = await ctx.addQuote(method, 8, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.droppedMintResponses = 1;
      ctx.h.mint.restoreBehavior = 'none';
      await expect(ctx.services.mint.execute(pending.id)).rejects.toThrow();
      await ctx.h.repo.mintOperationRepository.update({ ...pending, state: 'executing' });
      quote.amountPaid += 4;
      await ctx.services.mint.recoverPendingOperations();
      expect(ctx.requests(method)).toHaveLength(1);
      expect((await ctx.services.mint.getOperation(pending.id))?.state).toBe('executing');

      ctx.h.mint.restoreBehavior = 'all';
      await ctx.services.mint.recoverPendingOperations();
      expect(ctx.requests(method)).toHaveLength(1);
      expect((await ctx.services.mint.getOperation(pending.id))?.state).toBe('finalized');
    });

    it('recovers the first issuance if a 20008 retry races with Restore visibility', async () => {
      await ctx.addQuote(method, 8, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.restoreBehavior = 'unavailable';
      ctx.h.mint.droppedMintResponses = 1;
      await expect(ctx.services.mint.execute(pending.id)).rejects.toThrow();
      ctx.h.mint.restoreBehavior = 'all';
      let restores = 0;
      ctx.h.mint.restoreResponse = (r) => (++restores === 1 ? { outputs: [], signatures: [] } : r);
      ctx.h.mint.quoteCheckResponse = (r) => ({ ...r, amount_issued: 3 });
      await ctx.services.mint.recoverPendingOperations();
      expect(ctx.requests(method)).toHaveLength(2);
      expect(restores).toBe(2);
      expect((await ctx.services.mint.getOperation(pending.id))?.state).toBe('finalized');
    });

    it.each(['bolt12', 'onchain'] as const)(
      'settles concurrent and sequential legacy %s draws after 3 -> 7 movement',
      async (m) => {
        for (const timing of ['concurrent', 'sequential'] as const) {
          const qid = `${m}-${timing}`;
          const quote = await ctx.addQuote(m, 12, 3, qid);
          const [first, second] = [
            await ctx.prepareLegacy(m, qid),
            await ctx.prepareLegacy(m, qid),
          ];
          if (timing === 'concurrent')
            await Promise.all([ctx.reserve(first.id), ctx.reserve(second.id)]);
          expect((await ctx.services.mint.execute(first.id)).state).toBe('finalized');
          const submit = spyOn(
            Wallet.prototype,
            m === 'bolt12' ? 'mintProofsBolt12' : 'mintProofsOnchain',
          );
          try {
            const result = await ctx.services.mint.execute(second.id);
            expect(result.state === 'finalized' && result.startingAmountIssued?.equals(3)).toBe(
              true,
            );
            expect(submit).toHaveBeenCalledTimes(1);
            expect(submit.mock.calls[0]![1].amount_issued.equals(3)).toBe(true);
          } finally {
            submit.mockRestore();
          }
          expect(quote.amountIssued).toBe(11);
        }
      },
    );

    it('recovers a pre-upgrade legacy draw with no startingAmountIssued', async () => {
      await ctx.addQuote(method, 8, 3);
      const pending = await ctx.prepareLegacy(method);
      await ctx.h.repo.mintOperationRepository.update({ ...pending, state: 'executing' });
      await ctx.services.mint.recoverPendingOperations();
      expect(ctx.requests(method)).toHaveLength(1);
      expect((await ctx.services.mint.getOperation(pending.id))?.state).toBe('finalized');
    });

    it.each([10002, 11003, 20006] as const)(
      'retries a lost legacy draw after top-up with original SDK position and handles %d',
      async (code) => {
        ctx.h.mint.duplicateOutputCode = code;
        if (code === 20006) ctx.h.mint.quoteSignatureFormat = 'legacy';
        const quote = await ctx.addQuote(method, 8, 3);
        const pending = await ctx.prepareLegacy(method);
        ctx.h.mint.droppedMintResponses = 1;
        ctx.h.mint.restoreBehavior = 'unavailable';
        await expect(ctx.services.mint.execute(pending.id)).rejects.toThrow();

        quote.amountPaid += 4;
        ctx.h.mint.restoreBehavior = 'none';
        const submit = spyOn(Wallet.prototype, 'mintProofsOnchain');
        try {
          await ctx.services.mint.recoverPendingOperations();
          expect((await ctx.services.mint.getOperation(pending.id))?.state).toBe('executing');
          expect(submit.mock.calls[0]![1].amount_issued.equals(3)).toBe(true);
          await expect(submit.mock.results[0]!.value).rejects.toMatchObject({ code });

          ctx.h.mint.restoreBehavior = 'all';
          await ctx.services.mint.recoverPendingOperations();
        } finally {
          submit.mockRestore();
        }
        expect(quote.amountIssued).toBe(7);
        const result = await ctx.services.mint.getOperation(pending.id);
        expect(result?.state === 'finalized' && result.startingAmountIssued?.equals(3)).toBe(true);
      },
    );
  });
});
