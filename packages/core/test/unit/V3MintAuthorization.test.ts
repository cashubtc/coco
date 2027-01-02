import {
  Amount,
  OutputData,
  type OutputDataCreator,
  bytesToHex,
  deserializeMintKeys,
  hexToBytes,
  pointFromHexG1,
  pointFromHexG2,
  schnorrVerifyDigest,
  sumProofs,
  verifyUnblindedSignatureBls,
} from '@cashu/cashu-ts';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v3Id, v3Keys, v3Seed } from '../../../adapter-tests/src/fixtures/v3.ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { BatchMintOpsApi } from '../../api/BatchMintOpsApi.ts';
import { MintOpsApi } from '../../api/MintOpsApi.ts';
import {
  MintQuoteKeyError,
  MintQuoteValidationError,
  ProofValidationError,
} from '../../models/Error.ts';
import type { BatchMintOperation } from '../../operations/batchMint/BatchMintOperation.ts';
import { toCachedKeyset } from '../../proofs/KeysetSelection.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { MintOperationProcessor } from '../../services/watchers/MintOperationProcessor.ts';
import { createBatchMintHarness, foreignKey, ownedKey } from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';
import { outputKeysetServices } from '../fixtures/OutputKeysetHarness.ts';
import { v3BatchMintTranscript, v3MintTranscript } from '../fixtures/V3MintTranscript.ts';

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

type Method = 'bolt12' | 'onchain';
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
  let api: MintOpsApi;

  // Load the real Wallet directly from test keysets below the five public admission gates.
  async function startSession(creator?: OutputDataCreator) {
    sessionDb = openDb();
    const activeRepo = sessionDb ? toRepos(sessionDb) : h.repo;
    await activeRepo.init();
    services = outputKeysetServices(activeRepo, v3Seed, creator);
    api = new MintOpsApi(services.mint, new BatchMintOpsApi(services.batch));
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
    });

  return {
    h,
    db,
    get mint() {
      return api;
    },
    get services() {
      return services;
    },
    restartSession,
    addQuote,
    prepare: (method: Method, amount = draw) =>
      api.prepare({ quote: { mintUrl, method, quoteId }, amount }),
    storedQuote: (method: Method, id = quoteId) =>
      services.quoteLifecycle.getMintQuote(mintUrl, method, id),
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

describe.each(['memory', 'sqlite'] as const)('v3 Batch Mint authorization (%s)', (adapter) => {
  let ctx: Awaited<ReturnType<typeof createV3Context>>;
  beforeEach(async () => {
    ctx = await createV3Context(adapter);
  });
  afterEach(async () => {
    await ctx.dispose();
  });

  const secondId = 'another-quote';
  const members = [
    { quoteId, amount: 3 },
    { quoteId: secondId, amount: 4 },
  ];
  const counter = () => ctx.h.repo.counterRepository.getCounter(mintUrl, v3Id);
  const ready = async () =>
    sumProofs(await ctx.h.repo.proofRepository.getAllReadyProofs()).toNumber();

  function expectSignedBatch(batch: BatchMintOperation) {
    const outputs = batch.outputData.keep.map(({ blindedMessage: o }) => ({
      ...o,
      amount: Number(o.amount),
    }));
    const terms = [
      { quoteId, draw: 3, lockKey: pubkey, issued: 7 },
      { quoteId: secondId, draw: 4, lockKey: ownedKey.publicKeyHex, issued: 0 },
    ];
    const valid = v3BatchMintTranscript(terms, outputs);
    const reordered = v3BatchMintTranscript(terms, [...outputs].reverse());
    const reversed = v3BatchMintTranscript([...terms].reverse(), outputs);
    const changed = v3BatchMintTranscript([terms[0]!, { ...terms[1]!, issued: 4 }], outputs);
    for (const request of ctx.h.mint.batchRequests) {
      expect(request.quotes).toEqual([quoteId, secondId]);
      expect(request.quote_amounts).toEqual([3, 4]);
      expect(request.outputs).toEqual(outputs);
      for (const [i, { lockKey }] of terms.entries()) {
        const verify = (digest: Uint8Array) =>
          schnorrVerifyDigest(request.signatures![i]!, digest, lockKey);
        expect(verify(valid.inputs[i]!.inputDigest)).toBe(true);
        expect(verify(valid.digest)).toBe(false);
        expect(verify(reordered.inputs[i]!.inputDigest)).toBe(false);
        expect(verify(reversed.inputs[1 - i]!.inputDigest)).toBe(false);
        expect(verify(changed.inputs[i]!.inputDigest)).toBe(false);
      }
    }
  }

  async function fund(method: Method) {
    // Three issued elsewhere, then four issued here. The mint's position is seven.
    const first = await ctx.addQuote(method, 16, 3);
    expect((await ctx.mint.execute(await ctx.prepare(method))).state).toBe('finalized');
    const second = await ctx.h.quote({
      method,
      quote: secondId,
      pubkey: ownedKey.publicKeyHex,
      amountPaid: 12,
    });
    return [first, second];
  }

  it.each(['bolt12', 'onchain'] as const)(
    'retains both %s positions after lost acceptance and stale replay, then restores once',
    async (method) => {
      const quotes = await fund(method);
      const { mint, repo } = ctx.h;
      mint.batchBehaviors.push('issue-then-drop');
      const admission = mint.requests.length;
      const batch = await ctx.mint.batch.execute({ mintUrl, method, members });
      expect(mint.requests.slice(admission).map((r) => r.path)).toEqual([
        `/v1/mint/quote/${method}/check`,
        `/v1/mint/${method}/batch`,
      ]);
      expect(mint.requests[admission]?.body).toEqual({ quotes: [quoteId, secondId] });
      expect(batch.state).toBe('executing');
      expect(quotes.map((q) => q.amountIssued)).toEqual([10, 4]);
      expect(await ready()).toBe(4);
      const allocated = await counter();
      expect(allocated?.counter).toBe(4);

      await ctx.restartSession();
      const stored = await ctx.mint.batch.get(batch.id);
      expect(stored?.members.map((m) => m.startingAmountIssued?.toNumber())).toEqual([7, 0]);
      for (const quote of quotes) {
        quote.amountPaid += 8;
        await ctx.services.quoteLifecycle.refreshMintQuote(mintUrl, method, quote.quote);
      }
      const start = mint.requests.length;
      await ctx.mint.batch.recovery.run();
      expect(mint.requests.slice(start).map((r) => r.path)).toEqual([`/v1/mint/${method}/batch`]);
      expect(await ctx.mint.batch.get(batch.id)).toMatchObject({
        state: 'executing',
        error: expect.stringContaining('invalid signature'),
      });
      for (const { quoteId } of members) {
        await expect(
          ctx.mint.prepare({ quote: { mintUrl, method, quoteId }, amount: 1 }),
        ).rejects.toMatchObject({ reason: 'quote_busy' });
      }
      expect(await ready()).toBe(4);

      // Only a subsequent ordered duplicate-output rejection permits NUT-09 (ADR-0016).
      mint.batchBehaviors.push({ code: 11003 });
      await ctx.mint.batch.recovery.run();
      await ctx.mint.batch.recovery.run();
      expect((await ctx.mint.batch.get(batch.id))?.state).toBe('finalized');
      expect(mint.requests.filter((r) => r.path === '/v1/restore')).toHaveLength(1);
      expect(ctx.requests(method)).toHaveLength(1);
      expect(mint.batchRequests).toHaveLength(3);
      expectSignedBatch(batch);
      const proofs = await repo.proofRepository.getProofsByOperationId(mintUrl, batch.id);
      expect(proofs).toHaveLength(3);
      expect(proofs.every((p) => p.id === v3Id && p.spend_info?.k && p.state === 'ready')).toBe(
        true,
      );
      expect(await ready()).toBe(11);
      expect(await counter()).toEqual(allocated);
      expect(quotes.map((q) => q.amountIssued)).toEqual([10, 4]);
    },
  );

  it('rolls back conflicting batch observations and verifies both positions on retry', async () => {
    const method = 'bolt12';
    const [first] = await fund(method);
    first!.amountPaid++;
    const before = await counter();
    const { mint } = ctx.h;
    mint.checkQuoteBatchResponse = ([a, b]) => Response.json([a, { ...b, amount_paid: 1 }]);
    await expect(ctx.mint.batch.execute({ mintUrl, method, members })).rejects.toThrow(
      'stale or conflicting',
    );
    expect(await counter()).toEqual(before);
    expect(await ctx.mint.batch.listInFlight()).toEqual([]);
    expect(mint.batchRequests).toHaveLength(0);
    await ctx.restartSession();
    expect((await ctx.storedQuote(method))?.amountPaid.toNumber()).toBe(16);
    mint.checkQuoteBatchResponse = undefined;
    const result = await ctx.mint.batch.execute({ mintUrl, method, members });
    expect(result.state).toBe('finalized');
    expect(result.members.map((m) => m.startingAmountIssued?.toNumber())).toEqual([7, 0]);
    expect(mint.requests.filter((r) => r.path.endsWith('/check')).map((r) => r.body)).toEqual([
      { quotes: [quoteId, secondId] },
      { quotes: [quoteId, secondId] },
    ]);
  });

  it('replays a lost request after top-ups without polling or replacing any member', async () => {
    const method = 'bolt12';
    const quotes = await fund(method);
    ctx.h.mint.batchBehaviors.push('network');
    const batch = await ctx.mint.batch.execute({ mintUrl, method, members });
    expect(batch.state).toBe('executing');
    await ctx.restartSession();
    for (const quote of quotes) quote.amountPaid += 12;
    const start = ctx.h.mint.requests.length;
    await ctx.mint.batch.recovery.run();
    expect(ctx.h.mint.requests.slice(start).map((r) => r.path)).toEqual(['/v1/mint/bolt12/batch']);
    expect((await ctx.mint.batch.get(batch.id))?.state).toBe('finalized');
    expect(ctx.h.mint.batchRequests).toHaveLength(2);
    expectSignedBatch(batch);
    expect(quotes.map((q) => q.amountIssued)).toEqual([10, 4]);
    expect(await ready()).toBe(11);
    const next = await ctx.mint.execute(await ctx.prepare(method));
    expect(next.state === 'finalized' && next.startingAmountIssued?.equals(10)).toBe(true);
  });

  it('fails an initial stale signature atomically and consumes the allocated positions', async () => {
    const method = 'onchain';
    const quotes = await fund(method);
    ctx.h.mint.onBatchReceived = () => {
      quotes[1]!.amountIssued = 1;
    };
    const result = await ctx.mint.batch.execute({ mintUrl, method, members });
    expect(result).toMatchObject({ state: 'failed', terminalFailure: { code: '20008' } });
    expect(quotes.map((q) => q.amountIssued)).toEqual([7, 1]);
    expect(await ready()).toBe(4);
    expect(ctx.h.mint.batchRequests).toHaveLength(1);
    expect((await counter())?.counter).toBe(4);
    ctx.h.mint.onBatchReceived = undefined;
    const next = await ctx.mint.batch.execute({ mintUrl, method, members });
    expect(next.state).toBe('finalized');
    expect(next.members.map((m) => m.startingAmountIssued?.toNumber())).toEqual([7, 1]);
    expect((await counter())?.counter).toBe(7);
    expect(ctx.requests(method)).toHaveLength(1);
  });

  it('rejects a foreign lock before allocating outputs or reserving any member', async () => {
    const method = 'onchain';
    await ctx.addQuote(method, 12);
    await ctx.h.quote({ method, quote: secondId, amountPaid: 8, pubkey: foreignKey.publicKeyHex });
    await expect(ctx.mint.batch.execute({ mintUrl, method, members })).rejects.toBeInstanceOf(
      MintQuoteKeyError,
    );
    expect(await counter()).toBeNull();
    expect(await ctx.mint.batch.listInFlight()).toHaveLength(0);
    expect(ctx.h.mint.batchRequests).toHaveLength(0);
  });

  it('replays a legacy locked and unlocked batch without positions on a mixed mint', async () => {
    const method = 'bolt11';
    await ctx.h.quote({ method, quote: quoteId, amount: 3, amountPaid: 3, pubkey });
    await ctx.h.quote({ method, quote: secondId, amount: 4, amountPaid: 4 });
    ctx.h.mint.batchBehaviors.push('network');
    const batch = await ctx.mint.batch.execute({ mintUrl, method, members });
    expect(batch.state).toBe('executing');
    await ctx.restartSession();
    await ctx.mint.batch.recovery.run();
    const result = await ctx.mint.batch.get(batch.id);
    expect(result?.state).toBe('finalized');
    for (const member of result!.members) expect(member).not.toHaveProperty('startingAmountIssued');
    expect(ctx.h.mint.batchRequests).toHaveLength(2);
    for (const request of ctx.h.mint.batchRequests) {
      expect(request.outputs.every((o) => o.id === ctx.h.mint.keysetId())).toBe(true);
      expect(request.signatures).toEqual([expect.any(String), null]);
    }
    expect(await ready()).toBe(7);
  });

  if (adapter === 'sqlite') {
    it('rolls back the entire admission if storage drops even a zero position', async () => {
      const method = 'onchain';
      await fund(method);
      const before = await counter();
      ctx.db!.exec(`CREATE TRIGGER omit_position AFTER INSERT ON coco_cashu_batch_mint_members
        WHEN NEW.ordinal = 1 BEGIN
          UPDATE coco_cashu_batch_mint_members SET startingAmountIssued = NULL
          WHERE operationId = NEW.operationId AND ordinal = NEW.ordinal;
        END`);
      await expect(ctx.mint.batch.execute({ mintUrl, method, members })).rejects.toThrow(
        'did not preserve the authorized request',
      );
      expect(ctx.h.mint.batchRequests).toHaveLength(0);
      expect(await counter()).toEqual(before);
      expect(await ctx.mint.batch.listInFlight()).toHaveLength(0);
    });

    it('keeps an incomplete saved v3 request reserved without guessing a missing zero', async () => {
      const method = 'bolt12';
      await fund(method);
      ctx.h.mint.batchBehaviors.push('network');
      const batch = await ctx.mint.batch.execute({ mintUrl, method, members });
      ctx.db!.run(
        'UPDATE coco_cashu_batch_mint_members SET startingAmountIssued = NULL WHERE operationId = ? AND ordinal = 1',
        [batch.id],
      );
      await ctx.restartSession();
      await ctx.mint.batch.recovery.run();
      expect(ctx.h.mint.batchRequests).toHaveLength(1);
      expect((await ctx.mint.batch.get(batch.id))?.state).toBe('executing');
      await expect(ctx.prepare(method)).rejects.toMatchObject({ reason: 'quote_busy' });
    });
  }
});

describe.each(['memory', 'sqlite'] as const)('Individual v3 Mint recovery (%s)', (adapter) => {
  let ctx: Awaited<ReturnType<typeof createV3Context>>;
  beforeEach(async () => {
    ctx = await createV3Context(adapter);
  });
  afterEach(async () => {
    await ctx.dispose();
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
    const result = await ctx.mint.execute(pending.id);
    expect(result.state === 'finalized' && result.startingAmountIssued?.equals(14)).toBe(true);
    expect((await ctx.storedQuote(method))?.amountIssued.equals(14)).toBe(true);
    expect(ctx.h.mint.requests.slice(start).map((r) => r.path)).toEqual([
      `/v1/mint/quote/${method}/${quoteId}`,
      `/v1/mint/${method}`,
    ]);
  });

  describe.each(['bolt12', 'onchain'] as const)('%s', (method) => {
    it('never signs from 7 after lost partial issuance and top-up, then restores once', async () => {
      const quote = await ctx.addQuote(method, 8, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.droppedMintResponses = 1;
      ctx.h.mint.restoreBehavior = 'unavailable';
      await expect(ctx.mint.execute(pending.id)).rejects.toThrow();
      expect(quote.amountIssued).toBe(7);
      expect(ctx.requests(method)).toHaveLength(1);

      await ctx.restartSession();
      expect((await ctx.storedQuote(method))?.amountIssued.toString()).toBe('3');
      ctx.h.mint.restoreBehavior = 'none';
      await ctx.mint.recovery.run();
      expect((await ctx.storedQuote(method))?.amountIssued.toString()).toBe('7');

      quote.amountPaid += 4;
      await ctx.mint.recovery.run();
      // Even a later check matching the original position cannot undo the observation of 7.
      ctx.h.mint.checkQuoteResponse = (r) => Response.json({ ...r, amount_issued: 3 });
      await ctx.mint.recovery.run();
      expect(ctx.requests(method)).toHaveLength(1);
      const executing = await ctx.mint.get(pending.id);
      expect(executing?.state === 'executing' && executing.startingAmountIssued?.toString()).toBe(
        '3',
      );
      expect(await ctx.h.repo.proofRepository.getAllReadyProofs()).toHaveLength(0);

      ctx.h.mint.restoreBehavior = 'all';
      await ctx.mint.recovery.run();
      await ctx.mint.recovery.run();
      expect(ctx.requests(method)).toHaveLength(1);
      const finalized = await ctx.mint.get(pending.id);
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

    it.each([0, 3])('re-signs exact ordered outputs after restart at issued=%d', async (issued) => {
      const quote = await ctx.addQuote(method, 12);
      const pending = await ctx.prepare(method, Amount.from(7));
      // A local reservation cannot prevent another wallet drawing before execution.
      quote.amountIssued = issued;
      expect(pending).not.toHaveProperty('startingAmountIssued');
      ctx.h.mint.mintRejections.push({ code: 20001 });
      ctx.h.mint.restoreBehavior = 'unavailable';
      await expect(ctx.mint.execute(pending.id)).rejects.toThrow();
      if (ctx.db) {
        expect(
          ctx.db
            .query('SELECT startingAmountIssued FROM coco_cashu_mint_operations WHERE id = ?')
            .get(pending.id),
        ).toEqual({ startingAmountIssued: String(issued) });
      }

      await ctx.restartSession();
      const stored = await ctx.mint.get(pending.id);
      expect(stored?.state === 'executing' && stored.startingAmountIssued?.equals(issued)).toBe(
        true,
      );
      ctx.h.mint.restoreBehavior = 'all';
      await ctx.mint.recovery.run();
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
      expect((await ctx.mint.get(pending.id))?.state).toBe('finalized');
    });
  });
});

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
        const pending = await ctx.mint.prepare({ quote: first, amount: draw });
        expect(pending.outputData.keep[0]!.blindedMessage.id).toBe(v3Id);
        const result = await ctx.mint.execute(pending.id);
        expect(result.state).toBe('finalized');
        expect(result).not.toHaveProperty('startingAmountIssued');
      },
    );

    it('rejects unlocked v3-only opt-out pre-payment and allows mixed legacy-only opt-out', async () => {
      const mixed = await create({ locked: false });
      expect(quoteReqs()[0]!.body).toEqual({ amount: 4, unit: 'sat' });
      ctx.h.mint.quotes.get(mixed.quoteId)!.amountPaid = 4;
      await ctx.services.quoteLifecycle.refreshMintQuote(mintUrl, 'bolt11', mixed.quoteId);
      const pending = await ctx.mint.prepare({ quote: mixed, amount: draw });
      expect(pending.outputData.keep[0]!.blindedMessage.id).toBe(ctx.h.mint.keysetId());
      expect((await ctx.mint.execute(pending.id)).state).toBe('finalized');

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
      'signs the published %s partial draw',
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
        ctx.h.mint.droppedMintResponses = 1;
        ctx.h.mint.restoreBehavior = 'none';
        await expect(ctx.mint.execute(pending.id)).rejects.toThrow();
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

    it.each(['bolt12', 'onchain'] as const)(
      'releases an initial %s 20008 without replay and permits a new draw',
      async (m) => {
        const quote = await ctx.addQuote(m, 12, 3);
        const pending = await ctx.prepare(m);
        // Another client draws after the GET. The mint verifies our signature against 7.
        ctx.h.mint.onQuoteChecked = () => {
          quote.amountIssued = 7;
        };
        const start = ctx.h.mint.requests.length;
        const failed = await ctx.mint.execute(pending.id);
        expect(failed).toMatchObject({
          state: 'failed',
          terminalFailure: { code: '20008', retryable: false },
        });
        expect(await ctx.mint.execute(pending.id)).toEqual(failed);
        expect(ctx.h.mint.requests.slice(start).map((r) => r.path)).toEqual([
          `/v1/mint/quote/${m}/${quoteId}`,
          `/v1/mint/${m}`,
        ]);
        const next = await ctx.prepare(m);
        const result = await ctx.mint.execute(next.id);
        expect(result.state === 'finalized' && result.startingAmountIssued?.equals(7)).toBe(true);
        expect(ctx.requests(m)[1]!.outputs).not.toEqual(ctx.requests(m)[0]!.outputs);
      },
    );

    it('does not automatically replace a rejected draw with the remaining balance', async () => {
      await ctx.addQuote('bolt12', 12, 3);
      const pending = await ctx.prepare('bolt12');
      ctx.h.mint.mintRejections.push({ code: 20008, detail: 'position already issued' });
      const { mint, quoteLifecycle, mintService, eventBus } = ctx.services;
      const processor = new MintOperationProcessor(mint, quoteLifecycle, mintService, eventBus);
      try {
        await processor.start();
        await processor.waitForCompletion();
        expect(await ctx.mint.listByQuote({ mintUrl, quoteId })).toMatchObject([
          { id: pending.id, state: 'failed', terminalFailure: { code: '20008' } },
        ]);
        expect(ctx.requests('bolt12')).toHaveLength(1);
      } finally {
        await processor.stop();
      }
    });

    it('keeps the original plan pending without signing a stale execution check', async () => {
      await ctx.addQuote(method, 8, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.checkQuoteResponse = (r) =>
        Response.json({ ...r, amount_paid: 4, amount_issued: 2 });
      await expect(ctx.mint.execute(pending.id)).rejects.toThrow('stale or conflicting');
      expect(await ctx.mint.get(pending.id)).toEqual(pending);
      expect(ctx.requests(method)).toHaveLength(0);
    });

    it('fails closed on a v3 draw missing startingAmountIssued until Restore finds proofs', async () => {
      const quote = await ctx.addQuote(method, 8, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.droppedMintResponses = 1;
      ctx.h.mint.restoreBehavior = 'none';
      await expect(ctx.mint.execute(pending.id)).rejects.toThrow();
      await ctx.h.repo.mintOperationRepository.update({ ...pending, state: 'executing' });
      quote.amountPaid += 4;
      await ctx.mint.recovery.run();
      expect(ctx.requests(method)).toHaveLength(1);
      expect((await ctx.mint.get(pending.id))?.state).toBe('executing');

      ctx.h.mint.restoreBehavior = 'all';
      await ctx.mint.recovery.run();
      expect(ctx.requests(method)).toHaveLength(1);
      expect((await ctx.mint.get(pending.id))?.state).toBe('finalized');
    });

    it('recovers the first issuance if a 20008 retry races with Restore visibility', async () => {
      await ctx.addQuote(method, 8, 3);
      const pending = await ctx.prepare(method);
      ctx.h.mint.restoreBehavior = 'unavailable';
      ctx.h.mint.droppedMintResponses = 1;
      await expect(ctx.mint.execute(pending.id)).rejects.toThrow();
      ctx.h.mint.restoreBehavior = 'all';
      let restores = 0;
      ctx.h.mint.restoreResponse = (r) => (++restores === 1 ? { outputs: [], signatures: [] } : r);
      ctx.h.mint.checkQuoteResponse = (r) => Response.json({ ...r, amount_issued: 3 });
      await ctx.mint.recovery.run();
      expect(ctx.requests(method)).toHaveLength(2);
      expect(restores).toBe(2);
      expect((await ctx.mint.get(pending.id))?.state).toBe('finalized');
    });
  });
});
