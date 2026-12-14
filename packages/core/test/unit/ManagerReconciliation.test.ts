import { Amount, PaymentRequestTransportType } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { ReconcileOptions } from '../../index.ts';
import { beginMeltExecution } from '../../operations/melt/MeltTransitions.ts';
import { beginMintExecution } from '../../operations/mint/MintTransitions.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import type { Plugin } from '../../plugin.ts';
import { createBatchMintHarness, type BatchMintHarness } from '../fixtures/BatchMintHarness.ts';
import { FakeBatchMint } from '../fixtures/BatchMintMint.ts';
import { ControlledSocket } from '../fixtures/ControlledSocket.ts';

const mintUrl = 'https://batch-mint.test';
const batch = '/v1/mint/bolt11/batch';
const check = '/v1/mint/quote/bolt11/check';
const repair = { mode: 'repair' } satisfies ReconcileOptions;
const ref = (quoteId: string) => ({ mintUrl, method: 'bolt11' as const, quoteId });

// Pause only the next matching HTTP request, leaving the real protocol and persistence in place.
function holdRequest(path: string) {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const serve = globalThis.fetch;
  let held = false;
  globalThis.fetch = (async (input, init) => {
    if (!held && new URL(String(input)).pathname === path) {
      held = true;
      started.resolve();
      await resume.promise;
    }
    return serve(input, init);
  }) as typeof fetch;
  return { started: started.promise, release: resume.resolve };
}

describe.each(['memory', 'sqlite'] as const)('Manager reconciliation (%s)', (adapter) => {
  let h: BatchMintHarness;
  let database: Database | undefined;
  let directory: string | undefined;
  let socket: ControlledSocket;

  function openStore() {
    if (adapter === 'memory') return undefined;
    directory ??= mkdtempSync(join(tmpdir(), 'coco-reconciliation-'));
    database = new Database(join(directory, 'wallet.sqlite'));
    return new SqlStorageRepositories({ database: new SqliteDb({ database }) });
  }

  beforeEach(async () => {
    socket = new ControlledSocket();
    h = await createBatchMintHarness({ repo: openStore(), webSocketFactory: () => socket });
    h.mint.requests.length = 0;
  });

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
    database?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const paths = () => h.mint.requests.map(({ path }) => path);
  const quote = (id: string, paid = false) =>
    h.quote({ quote: id, method: 'bolt11', amount: 8, amountPaid: paid ? 8 : 0 });
  const prepare = (id: string) => h.coco.ops.mint.prepare({ quote: ref(id), amount: 8 });

  async function closeStore() {
    await h.dispose();
    database?.close();
    h.mint.requests.length = 0;
  }

  async function interruptBatch() {
    const members = [{ quoteId: 'one' }, { quoteId: 'two' }];
    for (const { quoteId } of members) await quote(quoteId, true);
    h.mint.batchBehaviors.push('network');
    const interrupted = await h.coco.ops.mint.batch.execute({ mintUrl, method: 'bolt11', members });
    expect(interrupted.state).toBe('executing');
    h.mint.requests.length = 0;
    return interrupted;
  }

  it('leaves payment received while closed untouched until full reconciliation', async () => {
    const remote = await quote('away');
    const operation = await prepare('away');
    await closeStore();
    remote.amountPaid = 8;
    h = await createBatchMintHarness({ repo: openStore() ?? h.repo, mint: h.mint });

    expect(paths()).toEqual([]);
    expect((await h.coco.quotes.mint.get(ref('away')))?.amountPaid).toEqual(Amount.zero());
    expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('pending');
    await h.coco.reconcile();
    expect(paths()).toEqual([check, '/v1/mint/bolt11']);
    expect((await h.coco.ops.mint.get(operation.id))?.state).toBe('finalized');
  });

  // The destination has separate keys and issuance state. Both source payments succeed
  // while closed, but only one initial response made it back to the Wallet.
  function installSwapMint(mint: FakeBatchMint) {
    const destinationMintUrl = 'https://destination.test';
    const destinationMint = new FakeBatchMint(destinationMintUrl);
    destinationMint.rotateSatKeyset();
    const requests: string[] = [];
    let paid = false;
    globalThis.fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      if (path === '/v1/mint/quote/bolt11') {
        const { pubkey } = JSON.parse(String(init?.body));
        const quote = destinationMint.quotes.size ? 'interrupted-swap' : 'waiting-swap';
        const destination = destinationMint.addQuote({
          quote,
          method: 'bolt11',
          unit: 'sat',
          amount: 8,
          amountPaid: 0,
          pubkey,
        });
        destination.request = 'lnbc80n1' + quote;
        return Response.json(destinationMint.quoteResponse(destination.quote));
      }
      if (!path.startsWith('/v1/melt/')) {
        const remote =
          new URL(String(input)).origin === destinationMintUrl ? destinationMint : mint;
        return remote.handle(String(input), init);
      }
      const body = JSON.parse(String(init?.body ?? '{}'));
      const creating = path === '/v1/melt/quote/bolt11';
      const id = body.request ?? body.quote ?? path.split('/').pop();
      if (path === '/v1/melt/bolt11' && id === 'lnbc80n1interrupted-swap') {
        throw new TypeError('lost source payment response');
      }
      return Response.json({
        quote: id,
        request: id,
        amount: 8,
        unit: 'sat',
        fee_reserve: 0,
        expiry: 9_999_999_999,
        payment_preimage: null,
        change: [],
        state: creating ? 'UNPAID' : paid ? 'PAID' : 'PENDING',
      });
    }) as typeof fetch;

    return {
      destinationMintUrl,
      requests,
      settle() {
        paid = true;
        for (const quote of destinationMint.quotes.values()) quote.amountPaid = 8;
      },
    };
  }

  it('repairs interrupted families once on restart, then checks only waiting work on demand', async () => {
    const activations: string[] = [];
    const plugins: Plugin[] = [
      {
        name: 'incoming',
        onInit: (ctx) =>
          ctx.registerIncomingPaymentTransport({
            type: 'post',
            activate(operation) {
              activations.push(operation.id);
            },
            deactivate() {},
          }),
      },
    ];
    await h.dispose();
    h = await createBatchMintHarness({ repo: h.repo, mint: h.mint, plugins });
    const { coco, repo, mint } = h;
    const { destinationMintUrl, requests, settle } = installSwapMint(mint);
    await coco.mint.addMint(destinationMintUrl, { trusted: true });
    const proof = (secret: string) => ({
      id: mint.keysetId(),
      secret,
      amount: Amount.from(8),
      C: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
    });
    const token = (secret: string) => ({ mint: mintUrl, unit: 'sat', proofs: [proof(secret)] });
    await repo.proofRepository.saveProofs(
      mintUrl,
      ['a', 'b', 'c', 'd', 'e', 'f'].map((secret) => ({
        ...proof(secret),
        mintUrl,
        unit: 'sat',
        state: 'ready' as const,
      })),
    );
    const waiting = await coco.ops.send.prepare({ mintUrl, amount: 8 });
    await coco.ops.send.execute(waiting);
    const interrupted = await coco.ops.send.prepare({ mintUrl, amount: 8, forceSwap: true });
    mint.restoredProofState = 'PENDING';
    mint.swapRejections.push({ code: 99999 });
    await expect(coco.ops.send.execute(interrupted)).rejects.toThrow();

    const melt = async (invoice: string) => {
      const quote = await coco.quotes.melt.create({
        mintUrl,
        method: 'bolt11',
        methodData: { invoice },
      });
      return coco.ops.melt.prepare({ quote });
    };
    const pendingMelt = await melt('waiting');
    await coco.ops.melt.execute(pendingMelt);
    const interruptedMelt = await melt('interrupted');
    const startSwap = async (id: string) => {
      await coco.ops.mintSwap.prepare({
        id,
        sourceMintUrl: mintUrl,
        destinationMintUrl,
        destinationAmount: 8,
      });
      return coco.ops.mintSwap.execute(id);
    };
    const swap = await startSwap('waiting-swap');
    const interruptedSwap = await startSwap('interrupted-swap');
    expect((await coco.ops.melt.get(swap.sourceOperationId))?.state).toBe('pending');
    expect((await coco.ops.melt.get(interruptedSwap.sourceOperationId))?.state).toBe('executing');

    const incoming = coco.paymentRequests.incoming;
    const transport = { type: PaymentRequestTransportType.POST, target: 'https://receiver.test' };
    const active = await incoming.create({ amount: 8, transport });
    const request = await incoming.create({ amount: 8, transport });
    // The prepared child committed, but its link to the validating attempt did not.
    const attempts = repo.paymentRequestReceiveAttemptRepository;
    const update = attempts.update.bind(attempts);
    attempts.update = async (attempt) => {
      if (attempt.state === 'receiving') throw new Error('interrupted link');
      return update(attempt);
    };
    await expect(
      incoming.claimPayload(request, { ...token('child'), id: request.requestId }),
    ).rejects.toThrow('interrupted link');
    attempts.update = update;
    const [attempt] = await attempts.getByRequestOperationId(request.id);
    expect(attempt?.state).toBe('validating');
    const child = await repo.receiveOperationRepository.getByPaymentRequestAttemptId(attempt!.id);
    expect(child?.state).toBe('prepared');
    const standalone = await coco.ops.receive.prepare({ token: token('standalone') });
    mint.swapRejections.push({ code: 99999 });
    await expect(coco.ops.receive.execute(standalone)).rejects.toThrow();

    const away = await quote('away');
    const pendingMint = await prepare('away');
    await quote('interrupted', true);
    const executingMint = await prepare('interrupted');
    const executingBatch = await interruptBatch();
    // Model a crash after authorization and before either HTTP response.
    const runner = new RepositoryCoreTransactionRunner(repo);
    const now = Date.now();
    await runner.run((tx) =>
      tx.perform(beginMeltExecution, { operationId: interruptedMelt.id, now }),
    );
    await runner.run((tx) =>
      tx.perform(beginMintExecution, { operationId: executingMint.id, now }),
    );
    await closeStore();
    activations.length = requests.length = 0;
    mint.restoredProofState = 'UNSPENT';
    settle();
    away.amountPaid = 8;
    // The source is due for observation by the time the app reopens.
    const clock = spyOn(Date, 'now').mockReturnValue(now + 30_000);
    try {
      const reopened = openStore() ?? repo;
      const receives = reopened.receiveOperationRepository;
      const getPending = receives.getPending.bind(receives);
      let receiveScans = 0;
      receives.getPending = () => {
        receiveScans++;
        return getPending();
      };
      h = await createBatchMintHarness({ repo: reopened, mint, plugins });
      expect(receiveScans).toBe(1);
      const { ops, paymentRequests } = h.coco;
      expect(requests).toEqual([
        '/v1/checkstate',
        '/v1/swap',
        '/v1/melt/quote/bolt11/interrupted',
        '/v1/swap',
        '/v1/checkstate',
        '/v1/swap',
        '/v1/mint/quote/bolt11/interrupted',
        '/v1/mint/bolt11',
        batch,
        '/v1/melt/quote/bolt11/' + interruptedSwap.sourceQuote.quoteId,
      ]);
      expect(activations).toEqual([active.id]);
      expect((await ops.send.get(interrupted.id))?.state).toBe('pending');
      expect((await ops.send.get(waiting.id))?.state).toBe('pending');
      expect((await ops.melt.get(interruptedMelt.id))?.state).toBe('finalized');
      expect((await ops.melt.get(pendingMelt.id))?.state).toBe('pending');
      expect((await ops.receive.get(standalone.id))?.state).toBe('finalized');
      expect((await ops.receive.get(child!.id))?.state).toBe('finalized');
      expect((await paymentRequests.incoming.get(request.id))?.state).toBe('completed');
      expect((await ops.mint.get(executingMint.id))?.state).toBe('finalized');
      expect((await ops.mint.get(pendingMint.id))?.state).toBe('pending');
      expect((await ops.mint.batch.get(executingBatch.id))?.state).toBe('finalized');
      expect((await ops.mintSwap.get(swap.id))?.state).toBe('source_pending');
      expect((await ops.mintSwap.get(interruptedSwap.id))?.state).toBe('destination_funded');

      requests.length = 0;
      mint.restoredProofState = 'SPENT';
      await h.coco.reconcile(repair);
      expect(requests).toEqual([]);
      await h.coco.reconcile();
      // Parent enumeration order can differ between adapters.
      expect(requests.toSorted()).toEqual(
        [
          '/v1/checkstate',
          '/v1/checkstate',
          '/v1/melt/quote/bolt11/waiting',
          // Four canonical quotes, including the recovered issuance and batch members, in groups of three.
          check,
          check,
          '/v1/mint/bolt11',
          '/v1/melt/quote/bolt11/' + swap.sourceQuote.quoteId,
          '/v1/mint/quote/bolt11/' + swap.destinationQuote.quoteId,
          '/v1/mint/bolt11',
          '/v1/mint/quote/bolt11/' + interruptedSwap.destinationQuote.quoteId,
          '/v1/mint/bolt11',
        ].sort(),
      );
      expect((await ops.send.get(waiting.id))?.state).toBe('finalized');
      expect((await ops.send.get(interrupted.id))?.state).toBe('finalized');
      expect((await ops.melt.get(pendingMelt.id))?.state).toBe('finalized');
      expect((await ops.mint.get(pendingMint.id))?.state).toBe('finalized');
      expect((await ops.mint.get(swap.destinationOperationId))?.state).toBe('finalized');
      expect((await ops.mint.get(interruptedSwap.destinationOperationId))?.state).toBe('finalized');
      expect(receiveScans).toBe(3);
      expect(activations).toEqual([active.id]);

      // The scoped compatibility call still explicitly recovers transports.
      await paymentRequests.incoming.recovery.run();
      expect(activations).toEqual([active.id, active.id]);
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects unknown modes before polling or issuing a paid intent', async () => {
    const remote = await quote('paid');
    const op = await prepare('paid');
    remote.amountPaid = 8;
    // @ts-expect-error JavaScript callers can supply an invalid mode.
    await expect(h.coco.reconcile({ mode: 'repiar' })).rejects.toThrow(TypeError);
    expect(paths()).toEqual([]);
    expect((await h.coco.ops.mint.get(op.id))?.state).toBe('pending');
  });

  it('continues to paid Mint Operations when Send recovery cleans up the same init row', async () => {
    const remote = await quote('paid');
    const op = await prepare('paid');
    remote.amountPaid = 8;
    await h.repo.sendOperationRepository.create({
      id: 'legacy',
      state: 'init',
      mintUrl,
      amount: op.amount,
      unit: 'sat',
      method: 'default',
      methodData: {},
      createdAt: 100,
      updatedAt: 100,
    });
    await Promise.all([h.coco.reconcile(), h.coco.ops.send.recovery.run()]);
    expect(await h.coco.ops.send.get('legacy')).toBeNull();
    expect((await h.coco.ops.mint.get(op.id))?.state).toBe('finalized');
  });

  it('shares repair and lets full callers continue once while repair callers return', async () => {
    await interruptBatch();
    await quote('waiting');
    h.mint.batchBehaviors.push('server');
    const replay = holdRequest(batch);
    const polling = holdRequest(check);
    const first = h.coco.reconcile(repair);
    await replay.started;
    const second = h.coco.reconcile(repair);
    let completed = false;
    const full = h.coco.reconcile().then(() => {
      completed = true;
    });
    const joining = h.coco.reconcile({ mode: 'full' });
    replay.release();
    await polling.started;
    const lateFull = h.coco.reconcile();
    try {
      await Promise.all([first, second]);
      expect(completed).toBe(false);
      expect(paths()).toEqual([batch]);
    } finally {
      polling.release();
    }
    await Promise.all([full, joining, lateFull]);
    expect(paths()).toEqual([batch, check]);
  });

  it('queues one new repair for interruptions during pending checks without rescanning quotes', async () => {
    await quote('waiting');
    const polling = holdRequest(check);
    const full = h.coco.reconcile();
    await polling.started;
    const interrupted = await interruptBatch();
    const later = await quote('later');
    const pending = await prepare('later');
    later.amountPaid = 8;
    h.mint.batchBehaviors.push('server');
    const next = [h.coco.reconcile(repair), h.coco.reconcile(repair)];
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(paths()).toEqual([]);
    } finally {
      polling.release();
    }
    await Promise.all([full, ...next]);
    expect(paths()).toEqual([check, batch]);
    expect((await h.coco.ops.mint.batch.get(interrupted.id))?.state).toBe('executing');
    expect((await h.coco.ops.mint.get(pending.id))?.state).toBe('pending');
  });

  it('returns with automatic claims still collected for the next processing turn', async () => {
    await h.dispose();
    h = await createBatchMintHarness({
      repo: h.repo,
      mint: h.mint,
      processors: { mintOperationProcessor: { processIntervalMs: 60_000 } },
    });
    await h.coco.waitForMintOperationProcessor();
    (await quote('auto')).amountPaid = 8;
    await h.coco.reconcile();
    expect(paths()).toEqual([check]);
    expect(await h.coco.ops.mint.listByQuote(ref('auto'))).toEqual([]);
    expect((await h.coco.quotes.mint.get(ref('auto')))?.amountPaid).toEqual(Amount.from(8));
  });

  it('shares discovery errors only among callers waiting for that phase', async () => {
    const failure = new Error('quote enumeration failed');
    h.repo.mintQuoteRepository.getPendingMintQuotes = async () => {
      throw failure;
    };
    const pending = await Promise.allSettled([
      h.coco.reconcile(),
      h.coco.reconcile(repair),
      h.coco.reconcile(),
    ]);
    expect(pending).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: undefined },
      { status: 'rejected', reason: failure },
    ]);

    const repairFailure = new Error('Send enumeration failed');
    h.repo.sendOperationRepository.getPending = async () => {
      throw repairFailure;
    };
    const interrupted = await Promise.allSettled([h.coco.reconcile(repair), h.coco.reconcile()]);
    for (const result of interrupted)
      expect(result).toEqual({ status: 'rejected', reason: repairFailure });
  });

  for (const cleanupState of ['confirmed', 'unconfirmed'] as const) {
    it(`disposes after startup discovery fails and reports ${cleanupState} cleanup`, async () => {
      await h.dispose();
      const failure = new Error('cannot enumerate Sends');
      h.repo.sendOperationRepository.getPending = async () => {
        throw failure;
      };
      let disposed = false;
      const plugin: Plugin = {
        name: 'observe-disposal',
        onDispose() {
          disposed = true;
          if (cleanupState === 'unconfirmed') throw new Error('cleanup failed');
        },
      };
      const log = spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(
          createBatchMintHarness({ repo: h.repo, mint: h.mint, plugins: [plugin] }),
        ).rejects.toMatchObject({
          name: 'CocoInitializationError',
          cleanupState,
          cause: cleanupState === 'confirmed' ? failure : expect.any(AggregateError),
        });
      } finally {
        log.mockRestore();
      }
      expect(disposed).toBe(true);
    });
  }

  it('drains a failing repair before closing subscriptions and rejects new work', async () => {
    await h.coco.subscriptions.subscribe(mintUrl, 'proof_state', ['proof']);
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<never>();
    h.repo.sendOperationRepository.getPending = async () => {
      started.resolve();
      return result.promise;
    };
    const full = h.coco.reconcile();
    await started.promise;
    const disposal = h.dispose();
    try {
      await expect(h.coco.reconcile()).rejects.toThrow('Manager is disposed');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(socket.closed).toBe(false);
    } finally {
      result.reject(new Error('storage failed'));
    }
    await expect(full).rejects.toThrow('storage failed');
    await disposal;
    expect(socket.closed).toBe(true);
    await expect(h.coco.reconcile(repair)).rejects.toThrow('Manager is disposed');
  });

  it('finishes admitted repair work without starting pending checks during disposal', async () => {
    const interrupted = await interruptBatch();
    await quote('waiting');
    const replay = holdRequest(batch);
    const full = h.coco.reconcile();
    await replay.started;
    const disposal = h.dispose();
    replay.release();
    await Promise.all([full, disposal]);
    expect(paths()).toEqual([batch]);
    expect((await h.coco.ops.mint.batch.get(interrupted.id))?.state).toBe('finalized');
  });
});
