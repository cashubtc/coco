import { Amount, PaymentRequestTransportType } from '@cashu/cashu-ts';
import {
  initializeCoco,
  normalizeUnit,
  OperationInProgressError,
  type Manager,
} from '@cashu/coco-core';
import type { Repositories } from '@cashu/coco-core/adapter';
import type {
  PaymentRequestReceiveTransportHandler as TransportHandler,
  PluginContext,
} from '@cashu/coco-core/plugin';
import type { IntegrationTestOptions, IntegrationTestRunner } from './integration.ts';

type IngestPayload = PluginContext['paymentRequests']['incoming']['ingestPayload'];

// Interrupt the caller only after the real adapter has committed the requested attempt state.
export function afterAttemptCommitted(
  repositories: Repositories,
  operationId: string,
  state: 'received' | 'receiving',
  next: () => void | Promise<void>,
) {
  const transaction = repositories.withTransaction.bind(repositories);
  repositories.withTransaction = async (work) => {
    const result = await transaction(work);
    const attempts =
      await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
        operationId,
      );
    if (attempts.some((attempt) => attempt.state === state)) {
      repositories.withTransaction = transaction;
      await next();
    }
    return result;
  };
}

function pauseAfterDelivery(repositories: Repositories, operationId: string) {
  const recorded = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  afterAttemptCommitted(repositories, operationId, 'received', () => {
    recorded.resolve();
    return resume.promise;
  });
  return { recorded: recorded.promise, resume: resume.resolve };
}

export type FundWallet = (
  manager: Manager,
  mintUrl: string,
  amount: number,
  unit: string,
) => Promise<unknown>;

export function createReceiveTestWallets(options: IntegrationTestOptions, mintAmount: FundWallet) {
  const { mintUrl, createRepositories, logger } = options;
  const unit = normalizeUnit(options.customUnit ?? 'sat');
  const sessions = new Set<Manager>();
  const stores: (() => Promise<void>)[] = [];

  async function createWallet(beforeSeedRead?: () => Promise<void>) {
    const store = await createRepositories();
    const { repositories } = store;
    stores.push(() => store.dispose());
    const seed = crypto.getRandomValues(new Uint8Array(64));
    const open = async (
      handler?: TransportHandler | ((ingest: IngestPayload) => TransportHandler),
      repo = repositories,
    ) => {
      const manager = await initializeCoco({
        repo,
        seedGetter: async () => {
          await beforeSeedRead?.();
          return seed;
        },
        logger,
        plugins: handler
          ? [
              {
                name: 'incoming-post-transport',
                onInit: (ctx) =>
                  ctx.registerIncomingPaymentTransport(
                    typeof handler === 'function'
                      ? handler(ctx.paymentRequests.incoming.ingestPayload)
                      : handler,
                  ),
              },
            ]
          : [],
        watchers: {
          mintOperationWatcher: { disabled: true },
          meltQuoteWatcher: { disabled: true },
          proofStateWatcher: { disabled: true },
        },
        processors: {
          mintOperationProcessor: { disabled: true },
          meltSettlementProcessor: { disabled: true },
          mintSwapOperationProcessor: { disabled: true },
        },
      });
      sessions.add(manager);
      return manager;
    };

    async function restart(manager: Manager) {
      await close(manager);
      const repo = store.reopen ? await store.reopen() : repositories;
      return { manager: await open(undefined, repo), repositories: repo };
    }
    return { open, repositories, restart };
  }

  async function fundedPayload(amount = 7, coverReceiverFees = true) {
    const { open: openPayer } = await createWallet();
    const payer = await openPayer();
    await payer.mint.addMint(mintUrl, { trusted: true });
    await mintAmount(payer, mintUrl, amount + 25, unit);
    const prepared = await payer.ops.send.prepare({
      mintUrl,
      amount,
      unit,
      coverReceiverFees,
    });
    const { token } = await payer.ops.send.execute(prepared);
    return { id: 'during-activation', mint: mintUrl, unit, proofs: token.proofs };
  }

  async function close(manager: Manager) {
    await manager.dispose();
    sessions.delete(manager);
  }

  async function cleanup() {
    for (const session of sessions) await session.dispose();
    sessions.clear();
    for (const dispose of stores.splice(0)) await dispose();
  }

  return { unit, createWallet, fundedPayload, close, cleanup };
}

export function runPaymentRequestReceiveLifecycleTests(
  options: IntegrationTestOptions,
  runner: IntegrationTestRunner,
  mintAmount: FundWallet,
): void {
  const { describe, it, afterEach, expect } = runner;
  const { mintUrl } = options;
  const post = { type: PaymentRequestTransportType.POST, target: 'https://receiver.test/pay' };
  const { unit, createWallet, fundedPayload, close, cleanup } = createReceiveTestWallets(
    options,
    mintAmount,
  );

  // Interleave the other session only after a real root read has released the adapter's gate.
  async function createPreflightRace() {
    const { open, repositories } = await createWallet();
    const writer = await open();
    await writer.mint.addMint(mintUrl, { trusted: true });
    const attempts = repositories.paymentRequestReceiveAttemptRepository;
    const reads: typeof attempts = Object.create(attempts);
    let writes = 0;
    const reader = await open(undefined, {
      ...repositories,
      init: () => repositories.init(),
      paymentRequestReceiveAttemptRepository: reads,
      withTransaction: (work) => {
        writes++;
        return repositories.withTransaction(work);
      },
    });
    writes = 0;
    return {
      incoming: reader.paymentRequests.incoming,
      other: writer.paymentRequests.incoming,
      wallet: reader.wallet,
      attempts,
      reads,
      readerWrites: () => writes,
    };
  }

  describe('Incoming payment request lifecycle', () => {
    afterEach(cleanup);

    it('releases a plugin transport registration independently of ingestion', async () => {
      const { open } = await createWallet();
      const manager = await open();
      let unregister!: () => void;
      const installed = Promise.withResolvers<void>();
      let cleanups = 0;
      const activated: string[] = [];
      manager.use({
        name: 'removable-transport',
        onInit(ctx) {
          unregister = ctx.registerIncomingPaymentTransport({
            type: 'post',
            createRequestTransport: () => post,
            activate(operation) {
              activated.push(operation.id);
            },
            deactivate() {},
          });
          installed.resolve();
          return () => {
            unregister();
            cleanups++;
          };
        },
      });
      await installed.promise;
      const incoming = manager.paymentRequests.incoming;
      const request = await incoming.create({ amount: 7, unit, transport: 'post' });
      expect(activated[0]).toBe(request.id);
      await incoming.cancel(request.id);
      unregister();
      await expect(incoming.create({ amount: 7, unit, transport: 'post' })).rejects.toThrow(
        "Transport 'post' is not supported",
      );
      await manager.dispose();
      expect(cleanups).toBe(1);
    });

    it('creates only one active request when two sessions compete for the same ID', async () => {
      const { open } = await createWallet();
      const other = await open();
      const request = { requestId: 'shared-id', amount: 7, unit };
      let activations = 0;
      const first = await open({
        type: 'post',
        async createRequestTransport() {
          // The first session passed preflight. Commit the competing request before it can insert.
          await other.paymentRequests.incoming.create(request);
          return post;
        },
        activate() {
          activations++;
        },
        deactivate() {},
      });
      await expect(
        first.paymentRequests.incoming.create({ ...request, transport: 'post' }),
      ).rejects.toThrow('An active payment request already exists for request id shared-id');
      const active = await first.paymentRequests.incoming.list({ state: 'active' });
      expect(active).toHaveLength(1);
      expect(active[0]?.transport).toBe('inband');
      expect(activations).toBe(0);
    });

    it('persists cancellation across restart and allows the request ID to be reused', async () => {
      const { open } = await createWallet();
      const request = { requestId: 'reusable-id', amount: 7, unit, transport: post };
      const activated: string[] = [];
      let deactivatedState: string | undefined;
      const manager = await open({
        type: 'post',
        activate(operation) {
          activated.push(operation.id);
        },
        async deactivate(operation) {
          deactivatedState = (await manager.paymentRequests.incoming.get(operation.id))?.state;
          throw new Error('Transport offline');
        },
      });
      const incoming = manager.paymentRequests.incoming;
      const original = await incoming.create(request);
      const cancelled = await incoming.cancel(original.id, 'Order withdrawn');
      expect(cancelled.state).toBe('cancelled');
      expect(deactivatedState).toBe('cancelled');
      const replacement = await incoming.create(request);
      await close(manager);

      const reopened = await open({
        type: 'post',
        activate(operation) {
          activated.push(operation.id);
          throw new Error('Transport still offline');
        },
        deactivate() {},
      });
      const stored = await reopened.paymentRequests.incoming.get(original.id);
      expect(stored?.state).toBe('cancelled');
      expect(stored?.error).toBe('Order withdrawn');
      const active = await reopened.paymentRequests.incoming.list({ state: 'active' });
      expect(active).toHaveLength(1);
      expect(active[0]?.id).toBe(replacement.id);
      expect(activated.join(',')).toBe([original.id, replacement.id, replacement.id].join(','));
    });

    it('cancels an unpaid request when activation fails', async () => {
      const { open } = await createWallet();
      const manager = await open({
        type: 'post',
        activate() {
          throw new Error('Activation failed');
        },
        deactivate() {},
      });
      const incoming = manager.paymentRequests.incoming;
      await expect(incoming.create({ amount: 7, unit, transport: post })).rejects.toThrow(
        'Activation failed',
      );
      const requests = await incoming.list();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.state).toBe('cancelled');
      expect(requests[0]?.error).toBe('Activation failed');
    });

    it('rejects an ID-less direct claim during activation of a generated request', async () => {
      const payload = await fundedPayload();
      const { open } = await createWallet();
      let claim: Awaited<ReturnType<IngestPayload>> | undefined;
      const receiver = await open({
        type: 'post',
        async activate(operation) {
          claim = await receiver.paymentRequests.incoming.claimPayload(operation.id, {
            ...payload,
            id: undefined,
          });
          throw new Error('Activation interrupted');
        },
        deactivate() {},
      });
      await receiver.mint.addMint(mintUrl, { trusted: true });
      const incoming = receiver.paymentRequests.incoming;
      await expect(incoming.create({ amount: 7, unit, transport: post })).rejects.toThrow(
        'Activation interrupted',
      );
      expect(claim?.operation.requestId).toBeDefined();
      expect(claim?.attempt.state).toBe('rejected');
      expect(claim?.attempt.error).toContain('payload id does not match');
      expect((await incoming.list())[0]?.state).toBe('cancelled');
      expect((await receiver.wallet.balances.total({ units: [unit] })).spendable.isZero()).toBe(
        true,
      );
    }, 30000);

    for (const singleUse of [true, false]) {
      it(`preserves payment received during failed activation (singleUse=${singleUse})`, async () => {
        const payload = await fundedPayload();
        const { open: openReceiver } = await createWallet();
        const receiver = await openReceiver((ingest) => ({
          type: 'post',
          async activate() {
            await ingest(payload, { transport: 'post' });
            throw new Error('Activation failed after delivery');
          },
          deactivate() {},
        }));
        await receiver.mint.addMint(mintUrl, { trusted: true });
        const incoming = receiver.paymentRequests.incoming;
        await expect(
          incoming.create({
            requestId: payload.id,
            amount: 7,
            unit,
            mints: [mintUrl],
            singleUse,
            transport: post,
          }),
        ).rejects.toThrow('Activation failed after delivery');
        const requests = await incoming.list();
        expect(requests).toHaveLength(1);
        expect(requests[0]?.state).toBe(singleUse ? 'completed' : 'active');
        const replay = await incoming.ingestPayload(payload, { transport: 'post' });
        expect(replay.attempt.state).toBe('finalized');
        expect(replay.receiveOperation?.state).toBe('finalized');
        expect(
          (await receiver.wallet.balances.total({ units: [unit] })).spendable.equals(
            Amount.from(7),
          ),
        ).toBe(true);
      }, 30000);
    }

    it('accepts a delivery when activation throws immediately after ingestion starts', async () => {
      const payload = await fundedPayload();
      const { open, repositories } = await createWallet();
      const delivery = Promise.withResolvers<Awaited<ReturnType<IngestPayload>>>();
      let originalId = '';
      const receiver = await open((ingest) => ({
        type: 'post',
        activate(operation) {
          originalId = operation.id;
          delivery.resolve(ingest(payload));
          throw new Error('Activation interrupted');
        },
        deactivate() {},
      }));
      await receiver.mint.addMint(mintUrl, { trusted: true });
      const incoming = receiver.paymentRequests.incoming;
      const [paid] = await Promise.all([
        delivery.promise,
        expect(
          incoming.create({ requestId: payload.id, amount: 7, unit, transport: post }),
        ).rejects.toThrow('Activation interrupted'),
      ]);
      const replay = await incoming.ingestPayload(payload);
      expect(replay.operation.id).toBe(originalId);
      expect(replay.attempt.id).toBe(paid.attempt.id);
      const attempts =
        await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
          originalId,
        );
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.state).toBe('finalized');
      expect(
        (await receiver.wallet.balances.total({ units: [unit] })).spendable.equals(Amount.from(7)),
      ).toBe(true);
    }, 30000);

    for (const singleUse of [true, false]) {
      it(`handles simultaneous claims from separate sessions (singleUse=${singleUse})`, async () => {
        const firstPayload = await fundedPayload();
        const secondPayload = await fundedPayload();
        const { open, repositories } = await createWallet();
        const first = await open();
        const second = await open();
        await first.mint.addMint(mintUrl, { trusted: true });
        const request = await first.paymentRequests.incoming.create({
          requestId: firstPayload.id,
          amount: 7,
          unit,
          singleUse,
        });
        const claims = await Promise.allSettled([
          first.paymentRequests.incoming.claimPayload(request.id, firstPayload),
          second.paymentRequests.incoming.claimPayload(request.id, secondPayload),
        ]);
        expect(
          claims.filter(
            (claim) => claim.status === 'fulfilled' && claim.value.attempt.state === 'finalized',
          ),
        ).toHaveLength(singleUse ? 1 : 2);
        expect(
          claims.filter(
            (claim) =>
              claim.status === 'rejected' && claim.reason instanceof OperationInProgressError,
          ),
        ).toHaveLength(singleUse ? 1 : 0);
        const attempts =
          await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
            request.id,
          );
        expect(attempts.filter((attempt) => attempt.receiveOperationId)).toHaveLength(
          singleUse ? 1 : 2,
        );
        const balance = await first.wallet.balances.total({ units: [unit] });
        expect(balance.spendable.equals(Amount.from(singleUse ? 7 : 14))).toBe(true);
      }, 30000);
    }

    for (const reuseId of [false, true]) {
      it(`accepts a fresh payment alongside a settled replay (reuseId=${reuseId})`, async () => {
        const first = await fundedPayload();
        const second = await fundedPayload();
        const { open, repositories } = await createWallet();
        const receiver = await open();
        await receiver.mint.addMint(mintUrl, { trusted: true });
        const incoming = receiver.paymentRequests.incoming;
        const request = { requestId: first.id, amount: 7, unit, singleUse: reuseId };
        const original = await incoming.create(request);
        const settled = await incoming.ingestPayload(first);
        const active = reuseId ? await incoming.create(request) : original;

        const transaction = repositories.withTransaction.bind(repositories);
        let writes = 0;
        repositories.withTransaction = (work) => {
          writes++;
          return transaction(work);
        };
        const pause = pauseAfterDelivery(repositories, active.id);
        const payment = reuseId
          ? incoming.ingestPayload(second)
          : incoming.claimPayload(active.id, second);
        try {
          await Promise.race([pause.recorded, payment]);
          expect(incoming.diagnostics.isLocked(active.id)).toBe(true);
          expect(writes).toBe(1);
          const replay = await incoming.ingestPayload(first);
          expect(replay.attempt.id).toBe(settled.attempt.id);
          expect(replay.operation.id).toBe(original.id);
          const directReplay = await incoming.claimPayload(original.id, first);
          expect(directReplay.attempt.id).toBe(settled.attempt.id);
          expect(writes).toBe(1);
        } finally {
          repositories.withTransaction = transaction;
          pause.resume();
          await payment;
        }
        const fresh = await payment;
        expect(fresh.operation.id).toBe(active.id);
        expect(fresh.attempt.state).toBe('finalized');
        const attempts =
          await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
            active.id,
          );
        expect(attempts).toHaveLength(reuseId ? 1 : 2);
        expect(
          (await receiver.wallet.balances.total({ units: [unit] })).spendable.equals(
            Amount.from(14),
          ),
        ).toBe(true);
      }, 30000);
    }

    it('recovers the accepted payment when the caller changes the witness', async () => {
      const funded = await fundedPayload();
      const signatures: string[] = [];
      const payload = {
        ...funded,
        proofs: funded.proofs.map((proof) => ({ ...proof, witness: { signatures } })),
      };
      const { open, repositories } = await createWallet();
      const receiver = await open();
      await receiver.mint.addMint(mintUrl, { trusted: true });
      const incoming = receiver.paymentRequests.incoming;
      const request = await incoming.create({ requestId: funded.id, amount: 7, unit });
      afterAttemptCommitted(repositories, request.id, 'received', () => {
        throw new Error('Session interrupted after acceptance');
      });
      const delivery = incoming.ingestPayload(payload);
      signatures.push('changed by the caller');
      await expect(delivery).rejects.toThrow('Session interrupted after acceptance');
      const attempts = repositories.paymentRequestReceiveAttemptRepository;
      const [recorded] = await attempts.getByRequestOperationId(request.id);
      expect(recorded?.state).toBe('received');
      await close(receiver);

      const reopened = await open();
      const [recovered] = await attempts.getByRequestOperationId(request.id);
      expect(recovered?.state).toBe('finalized');
      const original = {
        ...funded,
        proofs: funded.proofs.map((proof) => ({ ...proof, witness: { signatures: [] } })),
      };
      const replay = await reopened.paymentRequests.incoming.ingestPayload(original);
      expect(replay.attempt.id).toBe(recorded?.id);
      expect(await attempts.getByRequestOperationId(request.id)).toHaveLength(1);
      expect(
        (await reopened.wallet.balances.total({ units: [unit] })).spendable.equals(Amount.from(7)),
      ).toBe(true);
    }, 30000);

    it('accepts redelivery when the competing single-use payment fails validation', async () => {
      const valid = await fundedPayload();
      const { open, repositories } = await createWallet();
      const first = await open();
      const second = await open();
      await first.mint.addMint(mintUrl, { trusted: true });
      const incoming = second.paymentRequests.incoming;
      const request = await incoming.create({ requestId: valid.id, amount: 7, unit });
      const pause = pauseAfterDelivery(repositories, request.id);
      const wrong = first.paymentRequests.incoming.ingestPayload({
        ...valid,
        unit: unit === 'sat' ? 'usd' : 'sat',
      });
      const source = { transport: 'post' as const, transportMessageId: 'valid-payment' };
      try {
        await Promise.race([pause.recorded, wrong]);
        await expect(incoming.ingestPayload(valid, source)).rejects.toThrow('already in progress');
      } finally {
        pause.resume();
        await wrong;
      }
      const rejected = await wrong;
      expect(rejected.attempt.state).toBe('rejected');
      expect(rejected.attempt.error).toContain('unit');
      expect(
        await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
          request.id,
        ),
      ).toHaveLength(1);
      const paid = await incoming.ingestPayload(valid, source);
      expect(paid.attempt.state).toBe('finalized');
      expect(paid.operation.state).toBe('completed');
      expect((await incoming.ingestPayload(valid, source)).attempt.id).toBe(paid.attempt.id);
      expect(
        (await second.wallet.balances.total({ units: [unit] })).spendable.equals(Amount.from(7)),
      ).toBe(true);
    }, 30000);

    for (const seedOutcome of ['available', 'unavailable'] as const) {
      it(`returns the payment settled by another session when the original seed becomes ${seedOutcome}`, async () => {
        const payload = await fundedPayload();
        const paused = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let pauseNextRead = false;
        const { open, repositories } = await createWallet(async () => {
          if (!pauseNextRead) return;
          pauseNextRead = false;
          paused.resolve();
          await resume.promise;
          if (seedOutcome === 'unavailable') throw new Error('Seed temporarily unavailable');
        });
        const first = await open();
        const second = await open();
        await first.mint.addMint(mintUrl, { trusted: true });
        const request = await first.paymentRequests.incoming.create({
          requestId: payload.id,
          amount: 7,
          unit,
        });
        pauseNextRead = true;
        const claim = first.paymentRequests.incoming.claimPayload(request, payload);
        try {
          expect(await Promise.race([paused.promise, claim])).toBe(undefined);
          await second.paymentRequests.incoming.recovery.run();
          expect((await second.paymentRequests.incoming.get(request.id))?.state).toBe('completed');
        } finally {
          resume.resolve();
        }
        const result = await claim;
        expect(result.attempt.state).toBe('finalized');
        expect(result.attempt.receiveOperationId).toBe(result.receiveOperation?.id);
        expect(await repositories.receiveOperationRepository.getByMintUrl(mintUrl)).toHaveLength(1);
        expect(
          await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
            request.id,
          ),
        ).toHaveLength(1);
        expect((await first.wallet.balances.total({ units: [unit] })).spendable.toString()).toBe(
          '7',
        );
      }, 30000);
    }

    it('deduplicates in-flight and settled deliveries and detects message ID conflicts', async () => {
      const firstPayload = await fundedPayload();
      const otherPayload = await fundedPayload();
      const { open, repositories } = await createWallet();
      const first = await open();
      const other = await open();
      await first.mint.addMint(mintUrl, { trusted: true });
      const incoming = other.paymentRequests.incoming;
      const request = await incoming.create({ requestId: firstPayload.id, amount: 7, unit });
      const source = { transport: 'post' as const, transportMessageId: 'first-payment' };
      const pause = pauseAfterDelivery(repositories, request.id);
      let submissions = 0;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
        if (String(args[0]) === `${mintUrl}/v1/swap`) submissions++;
        return originalFetch(...args);
      }, originalFetch);
      try {
        const claim = first.paymentRequests.incoming.claimPayload(request.id, firstPayload, source);
        try {
          await Promise.race([pause.recorded, claim]);
          expect(first.paymentRequests.incoming.diagnostics.isLocked(request.id)).toBe(true);
          await expect(incoming.ingestPayload(firstPayload)).rejects.toThrow('already in progress');
          await expect(incoming.ingestPayload(otherPayload, source)).rejects.toThrow(
            'belongs to a different payload',
          );
          await expect(incoming.ingestPayload(otherPayload)).rejects.toThrow('already in progress');
        } finally {
          pause.resume();
          await claim;
        }
        const paid = await claim;
        const replacement = await incoming.create({ requestId: firstPayload.id, amount: 7, unit });
        const replay = await incoming.ingestPayload({
          ...firstPayload,
          proofs: [...firstPayload.proofs].reverse(),
        });
        expect(replay.attempt.id).toBe(paid.attempt.id);
        expect(replay.operation.id).toBe(request.id);
        expect((await incoming.ingestPayload(firstPayload, source)).attempt.id).toBe(
          paid.attempt.id,
        );
        await expect(incoming.claimPayload(replacement.id, firstPayload, source)).rejects.toThrow(
          'belongs to another',
        );
        expect((await incoming.get(replacement.id))?.state).toBe('active');
        const attempts =
          await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
            request.id,
          );
        expect(attempts).toHaveLength(1);
        expect(attempts.filter((attempt) => attempt.state === 'finalized')).toHaveLength(1);
        expect(submissions).toBe(1);
        expect(
          (await other.wallet.balances.total({ units: [unit] })).spendable.equals(Amount.from(7)),
        ).toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    }, 30000);

    it('returns a duplicate when another session completes the request during preflight', async () => {
      const payload = await fundedPayload();
      const { incoming, other, wallet, attempts, reads, readerWrites } =
        await createPreflightRace();
      const request = await other.create({ requestId: payload.id, amount: 7, unit });
      let settledId: string | undefined;
      reads.getByRequestIdAndPayloadHash = async (...args) => {
        const existing = await attempts.getByRequestIdAndPayloadHash(...args);
        if (!existing) settledId = (await other.ingestPayload(payload)).attempt.id;
        return existing;
      };

      const replay = await incoming.ingestPayload(payload);
      expect(replay.attempt.id).toBe(settledId);
      expect(replay.attempt.state).toBe('finalized');
      expect(replay.operation.state).toBe('completed');
      expect(readerWrites()).toBe(0);
      expect(await attempts.getByRequestOperationId(request.id)).toHaveLength(1);
      expect(
        (await wallet.balances.total({ units: [unit] })).spendable.equals(Amount.from(7)),
      ).toBe(true);
    }, 30000);

    for (const method of ['ingestPayload', 'claimPayload'] as const) {
      it(`rejects a message ID bound to a different payment during preflight (${method})`, async () => {
        const payload = await fundedPayload();
        const competing = await fundedPayload();
        const { incoming, other, wallet, attempts, reads, readerWrites } =
          await createPreflightRace();
        const request = await other.create({
          requestId: payload.id,
          amount: 7,
          unit,
          singleUse: false,
        });
        const source = { transport: 'post' as const, transportMessageId: 'one' };
        reads.getByTransportMessageId = async (messageId) => {
          const existing = await attempts.getByTransportMessageId(messageId);
          if (!existing) {
            await other.ingestPayload(competing, source);
            await other.ingestPayload(payload, { ...source, transportMessageId: 'two' });
          }
          return existing;
        };

        const replay =
          method === 'ingestPayload'
            ? incoming.ingestPayload(payload, source)
            : incoming.claimPayload(request.id, payload, source);
        await expect(replay).rejects.toThrow('belongs to a different payload');
        expect(readerWrites()).toBe(0);
        expect(await attempts.getByRequestOperationId(request.id)).toHaveLength(2);
        expect(
          (await wallet.balances.total({ units: [unit] })).spendable.equals(Amount.from(14)),
        ).toBe(true);
      }, 30000);
    }

    it('rechecks a reused request ID when acceptance starts after preflight', async () => {
      const payload = await fundedPayload();
      const { open, repositories } = await createWallet();
      const receiver = await open();
      const other = await open();
      await receiver.mint.addMint(mintUrl, { trusted: true });
      const incoming = receiver.paymentRequests.incoming;
      const request = { requestId: payload.id, amount: 7, unit };
      const original = await incoming.create(request);
      const transaction = repositories.withTransaction.bind(repositories);
      let replacementId: string | undefined;
      let originalLocked = false;
      repositories.withTransaction = async (work) => {
        repositories.withTransaction = transaction;
        originalLocked = incoming.diagnostics.isLocked(original.id);
        await other.paymentRequests.incoming.cancel(original.id);
        const replacement = await other.paymentRequests.incoming.create(request);
        replacementId = replacement.id;
        return transaction(work);
      };
      const paid = await incoming.ingestPayload(payload);
      expect(originalLocked).toBe(true);
      expect(incoming.diagnostics.isLocked(original.id)).toBe(false);
      expect(paid.operation.id).toBe(replacementId);
      expect(paid.attempt.state).toBe('finalized');
      expect(
        await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
          original.id,
        ),
      ).toHaveLength(0);
      expect(
        (await receiver.wallet.balances.total({ units: [unit] })).spendable.equals(Amount.from(7)),
      ).toBe(true);
    }, 30000);

    it('returns a permanent rejection and accepts the payload after the request ID is reused', async () => {
      const payload = await fundedPayload();
      const { open } = await createWallet();
      const receiver = await open();
      await receiver.mint.addMint(mintUrl, { trusted: true });
      const incoming = receiver.paymentRequests.incoming;
      const original = await incoming.create({ requestId: payload.id, amount: 32, unit });
      const rejected = await incoming.claimPayload(original, payload);
      expect(rejected.attempt.state).toBe('rejected');
      expect(rejected.receiveOperation).toBe(undefined);
      expect(rejected.operation.state).toBe('active');
      await incoming.cancel(original.id);
      const replacement = await incoming.create({ requestId: payload.id, amount: 7, unit });
      const accepted = await incoming.ingestPayload(payload);
      expect(accepted.operation.id).toBe(replacement.id);
      expect(accepted.attempt.state).toBe('finalized');
    }, 30000);

    for (const retry of ['redelivery', 'restart'] as const) {
      it(`retries a temporary pre-child failure on ${retry}`, async () => {
        const payload = await fundedPayload();
        let readSeed: (() => Promise<void>) | undefined;
        const { open, repositories } = await createWallet(async () => {
          await readSeed?.();
        });
        const receiver = await open();
        await receiver.mint.addMint(mintUrl, { trusted: true });
        const incoming = receiver.paymentRequests.incoming;
        const request = await incoming.create({ requestId: payload.id, amount: 7, unit });
        const attempts = repositories.paymentRequestReceiveAttemptRepository;
        let checkpoint: Awaited<ReturnType<typeof attempts.getById>> = null;
        let failedReads = 0;
        readSeed = async () => {
          failedReads++;
          [checkpoint = null] = await attempts.getByRequestOperationId(request.id);
          throw new Error('Wallet seed temporarily unavailable');
        };
        await expect(incoming.claimPayload(request.id, payload)).rejects.toThrow(
          'Wallet seed temporarily unavailable',
        );
        expect(await attempts.getByRequestOperationId(request.id)).toHaveLength(0);
        if (retry === 'redelivery') {
          readSeed = undefined;
          expect((await incoming.ingestPayload(payload)).attempt.state).toBe('finalized');
          return;
        }

        // Reopen at the real checkpoint a process exit would leave before claim cleans up.
        await close(receiver);
        if (!checkpoint) throw new Error('Missing pre-child checkpoint');
        await attempts.create(checkpoint);
        const readsBeforeRestart = failedReads;
        const reopened = await open();
        expect(failedReads).toBeGreaterThan(readsBeforeRestart);
        const [retained] = await attempts.getByRequestOperationId(request.id);
        expect(retained?.state).toBe('validating');
        expect(retained?.payload?.proofs.length).toBe(payload.proofs.length);
        expect(retained?.receiveOperationId).toBe(undefined);
        readSeed = undefined;
        await reopened.paymentRequests.incoming.recovery.run();
        const replay = await reopened.paymentRequests.incoming.ingestPayload(payload);
        expect(replay.attempt.id).toBe(retained?.id);
        expect(replay.attempt.state).toBe('finalized');
        expect(
          (await reopened.wallet.balances.total({ units: [unit] })).spendable.equals(
            Amount.from(7),
          ),
        ).toBe(true);
      }, 30000);
    }

    it('keeps an in-flight payment claim alive when activation fails', async () => {
      const payload = await fundedPayload();
      const preparing = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let activating = false;
      const { open } = await createWallet(async () => {
        if (!activating) return;
        preparing.resolve();
        await resume.promise;
      });
      let claim: ReturnType<IngestPayload> | undefined;
      const receiver = await open((ingest) => ({
        type: 'post',
        async activate() {
          activating = true;
          claim = ingest(payload, { transport: 'post' });
          await Promise.race([preparing.promise, claim]);
          throw new Error('Activation interrupted');
        },
        deactivate() {},
      }));
      await receiver.mint.addMint(mintUrl, { trusted: true });
      const incoming = receiver.paymentRequests.incoming;
      try {
        await expect(
          incoming.create({
            requestId: payload.id,
            amount: 7,
            unit,
            transport: post,
          }),
        ).rejects.toThrow('Activation interrupted');
        const [request] = await incoming.list();
        expect(request?.state).toBe('active');
        expect((await receiver.wallet.balances.total({ units: [unit] })).spendable.isZero()).toBe(
          true,
        );
      } finally {
        resume.resolve();
        await claim;
      }
      const [request] = await incoming.list();
      expect(request?.state).toBe('completed');
      expect(
        (await receiver.wallet.balances.total({ units: [unit] })).spendable.equals(Amount.from(7)),
      ).toBe(true);
    }, 30000);
  });
}
