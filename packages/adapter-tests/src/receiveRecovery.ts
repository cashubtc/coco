import { sumProofs } from '@cashu/cashu-ts';
import type { Manager } from '@cashu/coco-core';
import type { Repositories } from '@cashu/coco-core/adapter';
import type { IntegrationTestOptions, IntegrationTestRunner } from './integration.ts';
import {
  afterAttemptCommitted,
  createReceiveTestWallets,
  type FundWallet,
} from './paymentRequestReceiveLifecycle.ts';

type Interruption = 'before swap' | 'after swap';

export function runReceiveRecoveryTests(
  options: IntegrationTestOptions,
  runner: IntegrationTestRunner,
  mintAmount: FundWallet,
) {
  const { describe, it, beforeEach, afterEach, expect } = runner;
  const { mintUrl } = options;
  const expectedFee = options.customUnit ? '0' : '1';
  const wallets = createReceiveTestWallets(options, mintAmount);
  const { unit } = wallets;
  let originalFetch: typeof fetch;

  // Keep immediate recovery offline until the test reconnects.
  function observeMint(interruption?: Interruption) {
    const wire = {
      swaps: [] as string[],
      committed: 0,
      restores: 0,
      reconnect() {
        interruption = undefined;
      },
    };
    globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
      const [url, init] = args;
      if (url === `${mintUrl}/v1/swap`) {
        wire.swaps.push(String(init?.body));
        if (interruption === 'before swap') throw new Error('Swap did not reach the mint');
        const response = await originalFetch(...args);
        if (response.ok) wire.committed++;
        if (interruption === 'after swap') {
          await response.arrayBuffer();
          throw new Error('Mint response lost');
        }
        return response;
      }
      if (url === `${mintUrl}/v1/checkstate` || url === `${mintUrl}/v1/restore`) {
        if (interruption) throw new Error('Mint unreachable');
        if (url === `${mintUrl}/v1/restore`) wire.restores++;
      }
      return originalFetch(...args);
    }, originalFetch);
    return wire;
  }

  async function receiver(interruption?: Interruption, gross?: number) {
    const payload = await wallets.fundedPayload(gross, gross === undefined);
    const { open, repositories, restart } = await wallets.createWallet();
    const manager = await open();
    await manager.mint.addMint(mintUrl, { trusted: true });
    const wire = observeMint(interruption);
    return { manager, repositories, payload, wire, restart: () => restart(manager) };
  }

  async function paymentRequest(interruption?: Interruption, amount = 7, gross?: number) {
    const wallet = await receiver(interruption, gross);
    const incoming = wallet.manager.paymentRequests.incoming;
    const request = await incoming.create({
      requestId: wallet.payload.id,
      amount,
      unit,
      mints: [mintUrl],
    });
    return { ...wallet, incoming, request };
  }

  async function linkedAttempt(repo: Repositories, operationId: string) {
    const attempts =
      await repo.paymentRequestReceiveAttemptRepository.getByRequestOperationId(operationId);
    expect(attempts).toHaveLength(1);
    const [attempt] = attempts;
    if (attempt?.state !== 'receiving' || !attempt.receiveOperationId)
      throw new Error('Expected a linked Receive');
    return { attempt, childId: attempt.receiveOperationId };
  }

  async function spendable(manager: Manager) {
    return (await manager.wallet.balances.total({ units: [unit] })).spendable.toString();
  }

  describe('Shared Receive recovery', () => {
    beforeEach(() => {
      originalFetch = globalThis.fetch;
    });
    afterEach(async () => {
      globalThis.fetch = originalFetch;
      await wallets.cleanup();
    });

    it('rolls back child preparation and output allocation when the attempt link fails', async () => {
      const {
        manager: initial,
        incoming,
        request,
        payload,
        repositories: repo,
        wire,
        restart,
      } = await paymentRequest();
      let linkIncludedPreparedChild = false;
      const transact = repo.withTransaction.bind(repo);
      repo.withTransaction = (work) =>
        transact(async (scope) => {
          const result = await work(scope);
          const [attempt] =
            await scope.paymentRequestReceiveAttemptRepository.getByRequestOperationId(request.id);
          if (attempt?.state === 'receiving' && attempt.receiveOperationId) {
            repo.withTransaction = transact;
            const child = await scope.receiveOperationRepository.getById(
              attempt.receiveOperationId,
            );
            linkIncludedPreparedChild = !!(
              child?.state === 'prepared' &&
              child.source?.type === 'payment-request' &&
              child.source.attemptId === attempt.id &&
              child.source.requestOperationId === request.id &&
              child.outputData.keep.length &&
              attempt.fee?.equals(child.fee) &&
              attempt.netAmount?.equals(child.amount.subtract(child.fee))
            );
            throw new Error('Cannot commit child link');
          }
          return result;
        });
      const counter = (store: Repositories) =>
        store.counterRepository.getCounter(mintUrl, payload.proofs[0]!.id);
      const before = await counter(repo);
      let published = 0;
      initial.on('receive-op:prepared', () => {
        published++;
      });
      await expect(incoming.claimPayload(request, payload)).rejects.toThrow(
        'Cannot commit child link',
      );
      expect(linkIncludedPreparedChild).toBe(true);
      expect(published).toBe(0);
      const { manager, repositories } = await restart();
      expect(await repositories.receiveOperationRepository.getByMintUrl(mintUrl)).toHaveLength(0);
      expect((await counter(repositories))?.counter).toBe(before?.counter);
      expect(
        await repositories.paymentRequestReceiveAttemptRepository.getByRequestOperationId(
          request.id,
        ),
      ).toHaveLength(0);
      expect(wire.swaps).toHaveLength(0);
      expect(await spendable(manager)).toBe('0');
      const paid = await manager.paymentRequests.incoming.claimPayload(request, payload);
      expect(paid.attempt.state).toBe('finalized');
      expect(paid.attempt.receiveOperationId).toBe(paid.receiveOperation?.id);
      expect(wire.swaps).toHaveLength(1);
      expect(await spendable(manager)).toBe('7');
    }, 30000);

    for (const failedWrite of ['attempt', 'parent'] as const) {
      it(`returns a settled claim when the first ${failedWrite} finalization write fails`, async () => {
        const { manager, repositories, incoming, request, payload, wire } = await paymentRequest();
        let failures = 0;
        function failOnce() {
          if (!failures) {
            failures++;
            throw new Error('Temporary finalization write failure');
          }
        }
        if (failedWrite === 'attempt') {
          const attempts = repositories.paymentRequestReceiveAttemptRepository;
          const update = attempts.update.bind(attempts);
          attempts.update = async (attempt) => {
            if (attempt.state === 'finalized') failOnce();
            return update(attempt);
          };
        } else {
          const parents = repositories.paymentRequestReceiveOperationRepository;
          const update = parents.update.bind(parents);
          parents.update = async (parent) => {
            if (parent.state === 'completed') failOnce();
            return update(parent);
          };
        }
        const paid = await incoming.claimPayload(request, payload);
        expect(failures).toBe(1);
        expect(paid.attempt.state).toBe('finalized');
        expect(paid.operation.state).toBe('completed');
        expect(paid.receiveOperation?.state).toBe('finalized');
        expect((await incoming.claimPayload(request, payload)).attempt.id).toBe(paid.attempt.id);
        expect(await spendable(manager)).toBe('7');
        expect(wire.swaps).toHaveLength(1);
      }, 30000);
    }

    for (const gross of [100, 101]) {
      it(`checks the NUT-18 net amount before swapping a ${gross}-unit delivery`, async () => {
        const { manager, incoming, request, payload, repositories, wire } = await paymentRequest(
          undefined,
          100,
          gross,
        );
        const result = await incoming.claimPayload(request, payload);
        const fee = options.customUnit ? 0 : 1;
        if (gross - fee < 100) {
          expect(result.attempt.state).toBe('rejected');
          expect(result.operation.state).toBe('active');
          expect(await repositories.receiveOperationRepository.getByMintUrl(mintUrl)).toHaveLength(
            0,
          );
          expect(wire.swaps).toHaveLength(0);
          expect(await spendable(manager)).toBe('0');
        } else {
          expect(result.attempt.state).toBe('finalized');
          expect(result.attempt.fee?.toString()).toBe(String(fee));
          expect(result.attempt.netAmount?.toString()).toBe(String(gross - fee));
          expect(wire.swaps).toHaveLength(1);
          expect(await spendable(manager)).toBe(String(gross - fee));
        }
      }, 30000);
    }
    for (const legacy of ['init', 'prepared', 'short prepared'] as const) {
      it(`reopens a legacy ${legacy} child with only its attempt source`, async () => {
        const short = legacy === 'short prepared';
        const {
          manager,
          repositories,
          request,
          wire,
          restart,
          payload: token,
        } = await paymentRequest(undefined, short ? 8 : 7);
        const attemptId = 'old-attempt';
        const source = {
          type: 'payment-request' as const,
          requestOperationId: request.id,
          requestId: request.requestId,
          attemptId,
          transport: 'inband' as const,
        };
        const grossAmount = sumProofs(token.proofs);
        // Construct the on-disk layout left by older wallets between preparing and linking.
        let childId: string;
        if (legacy === 'init') {
          childId = 'old-init';
          await repositories.receiveOperationRepository.create({
            id: childId,
            state: 'init',
            mintUrl,
            unit,
            amount: grossAmount,
            inputProofs: token.proofs,
            source,
            createdAt: 1,
            updatedAt: 1,
          });
        } else {
          const prepared = await manager.ops.receive.prepare({ token });
          childId = prepared.id;
          await repositories.receiveOperationRepository.update({ ...prepared, source });
        }
        await repositories.paymentRequestReceiveAttemptRepository.create({
          id: attemptId,
          requestOperationId: request.id,
          requestId: request.requestId,
          transport: 'inband',
          payloadHash: 'legacy-without-payload',
          mintUrl,
          unit,
          grossAmount,
          state: 'validating',
          createdAt: 1,
          updatedAt: 1,
        });
        if (short) await expect(manager.ops.receive.execute(childId)).rejects.toThrow('net amount');
        const { manager: reopened, repositories: persisted } = await restart();
        await reopened.paymentRequests.incoming.recovery.run();
        const attempt = await persisted.paymentRequestReceiveAttemptRepository.getById(attemptId);
        expect(attempt?.state).toBe(short ? 'rejected' : 'finalized');
        expect((await reopened.paymentRequests.incoming.get(request.id))?.state).toBe(
          short ? 'active' : 'completed',
        );
        expect((await reopened.ops.receive.get(childId))?.state).toBe(
          short ? 'rolled_back' : 'finalized',
        );
        expect(await persisted.receiveOperationRepository.getByMintUrl(mintUrl)).toHaveLength(1);
        if (!short) {
          expect(attempt?.receiveOperationId).toBe(childId);
          expect(attempt?.netAmount?.toString()).toBe('7');
          expect(attempt?.fee?.toString()).toBe(grossAmount.subtract(7).toString());
        }
        expect(wire.swaps).toHaveLength(short ? 0 : 1);
        expect(await spendable(reopened)).toBe(short ? '0' : '7');
      }, 30000);
    }

    it('leaves a legacy child untouched when its attempt belongs to another request', async () => {
      const { manager, incoming, request, payload, repositories, wire, restart } =
        await paymentRequest();
      const other = await incoming.create({ amount: 7, unit, mints: [mintUrl] });
      const prepared = await manager.ops.receive.prepare({ token: payload });
      await repositories.receiveOperationRepository.update({
        ...prepared,
        source: {
          type: 'payment-request',
          requestOperationId: request.id,
          attemptId: 'legacy',
          transport: 'inband',
        },
      });
      await repositories.paymentRequestReceiveAttemptRepository.create({
        id: 'legacy',
        requestOperationId: other.id,
        requestId: other.requestId,
        transport: 'inband',
        payloadHash: 'legacy',
        mintUrl,
        unit,
        grossAmount: prepared.amount,
        state: 'validating',
        createdAt: 1,
        updatedAt: 1,
      });

      const { manager: reopened, repositories: store } = await restart();
      expect((await store.paymentRequestReceiveAttemptRepository.getById('legacy'))?.state).toBe(
        'validating',
      );
      await expect(reopened.ops.receive.execute(prepared.id)).rejects.toThrow(
        'different payment request',
      );
      expect((await reopened.ops.receive.get(prepared.id))?.state).toBe('prepared');
      expect((await reopened.paymentRequests.incoming.get(other.id))?.state).toBe('active');
      expect(wire.swaps).toHaveLength(0);
      expect(await spendable(reopened)).toBe('0');
    }, 30000);

    it('accepts redelivery after restart when both the legacy child and payload are missing', async () => {
      const { request, repositories, wire, restart, payload } = await paymentRequest();
      const source = { transport: 'post' as const, transportMessageId: 'old-delivery' };
      await repositories.paymentRequestReceiveAttemptRepository.create({
        id: 'old-attempt',
        requestOperationId: request.id,
        requestId: request.requestId,
        ...source,
        payloadHash: 'old-hash',
        mintUrl,
        unit,
        grossAmount: sumProofs(payload.proofs),
        receiveOperationId: 'missing-child',
        state: 'receiving',
        createdAt: 1,
        updatedAt: 1,
      });
      const { manager, repositories: reopened } = await restart();
      const attempts = reopened.paymentRequestReceiveAttemptRepository;
      expect(await attempts.getById('old-attempt')).toBe(null);
      expect(wire.swaps).toHaveLength(0);
      const result = await manager.paymentRequests.incoming.ingestPayload(payload, source);
      expect(result.attempt.state).toBe('finalized');
      expect(await attempts.getByRequestOperationId(request.id)).toHaveLength(1);
      expect(wire.swaps).toHaveLength(1);
      expect(await spendable(manager)).toBe('7');
    }, 30000);

    it('rejects an altered stored payload on restart before allocating a child', async () => {
      const { request, repositories, wire, restart, payload } = await paymentRequest();
      await repositories.paymentRequestReceiveAttemptRepository.create({
        id: 'altered',
        requestOperationId: request.id,
        requestId: request.requestId,
        transport: 'inband',
        payloadHash: 'hash-before-corruption',
        payload,
        mintUrl,
        unit,
        grossAmount: sumProofs(payload.proofs),
        state: 'received',
        createdAt: 1,
        updatedAt: 1,
      });
      const { manager, repositories: reopened } = await restart();
      const attempt = await reopened.paymentRequestReceiveAttemptRepository.getById('altered');
      expect(attempt?.state).toBe('rejected');
      expect(attempt?.error).toContain('hash mismatch');
      expect(await reopened.receiveOperationRepository.getByMintUrl(mintUrl)).toHaveLength(0);
      expect((await manager.paymentRequests.incoming.get(request.id))?.state).toBe('active');
      expect(wire.swaps).toHaveLength(0);
    }, 30000);

    it('restores a standalone Receive after losing the mint response', async () => {
      const { manager, payload, wire, restart } = await receiver('after swap');
      await expect(manager.wallet.receive(payload)).rejects.toThrow();
      const [pending] = await manager.ops.receive.listInFlight();
      if (pending?.state !== 'executing') throw new Error('Expected an unresolved swap');
      expect(wire.committed).toBe(1);
      expect(await spendable(manager)).toBe('0');

      wire.reconnect();
      const { manager: reopened } = await restart();
      expect((await reopened.ops.receive.get(pending.id))?.state).toBe('finalized');
      expect(wire.restores).toBeGreaterThan(0);
      expect(wire.swaps).toHaveLength(1);
      expect(await spendable(reopened)).toBe('7');
    }, 30000);

    it('resumes a prepared payment request child after the first link commits', async () => {
      const { manager, incoming, request, payload, repositories, wire, restart } =
        await paymentRequest();
      afterAttemptCommitted(repositories, request.id, 'receiving', () => {
        throw new Error('Interrupted after child link');
      });
      await expect(incoming.claimPayload(request, payload)).rejects.toThrow(
        'Interrupted after child link',
      );
      const { attempt, childId } = await linkedAttempt(repositories, request.id);
      expect(attempt.fee?.toString()).toBe(expectedFee);
      expect(attempt.netAmount?.toString()).toBe('7');
      await manager.ops.receive.recovery.run();
      expect((await manager.ops.receive.get(childId))?.state).toBe('prepared');
      expect(wire.swaps).toHaveLength(0);
      expect(await spendable(manager)).toBe('0');

      const { manager: reopened, repositories: store } = await restart();
      const settled = await store.paymentRequestReceiveAttemptRepository.getById(attempt.id);
      expect(settled?.receiveOperationId).toBe(childId);
      expect(settled?.state).toBe('finalized');
      expect((await reopened.ops.receive.get(childId))?.state).toBe('finalized');
      expect((await reopened.paymentRequests.incoming.get(request.id))?.state).toBe('completed');
      expect(wire.swaps).toHaveLength(1);
      expect(await spendable(reopened)).toBe('7');
    }, 30000);

    it('replays the saved swap for an executing payment request child after restart', async () => {
      const {
        manager: initial,
        incoming,
        request,
        payload,
        repositories,
        wire,
        restart,
      } = await paymentRequest('before swap');
      await expect(incoming.claimPayload(request, payload)).rejects.toThrow();
      const { attempt, childId } = await linkedAttempt(repositories, request.id);
      expect((await initial.ops.receive.get(childId))?.state).toBe('executing');
      expect(wire.swaps).toHaveLength(1);

      const { manager, repositories: store } = await restart();
      const persisted = store.paymentRequestReceiveAttemptRepository;
      expect((await manager.ops.receive.get(childId))?.state).toBe('executing');
      expect((await persisted.getById(attempt.id))?.state).toBe('receiving');
      expect(wire.swaps).toHaveLength(1);
      expect(await spendable(manager)).toBe('0');

      wire.reconnect();
      await manager.ops.receive.recovery.run();
      expect((await manager.ops.receive.get(childId))?.state).toBe('finalized');
      await manager.paymentRequests.incoming.recovery.run();
      expect((await persisted.getById(attempt.id))?.state).toBe('finalized');
      expect((await manager.paymentRequests.incoming.get(request.id))?.state).toBe('completed');
      expect(wire.swaps).toHaveLength(2);
      expect(wire.swaps[1]).toBe(wire.swaps[0]);
      expect(wire.committed).toBe(1);
      expect(await spendable(manager)).toBe('7');
    }, 30000);

    it('records the child amounts when recovery prepares an accepted delivery', async () => {
      const { incoming, request, payload, repositories, wire, restart } =
        await paymentRequest('before swap');
      const source = {
        transport: 'post' as const,
        transportMessageId: 'delivery',
        senderPubkey: 'payer',
      };
      const delivery = { ...payload, memo: 'Order' };
      afterAttemptCommitted(repositories, request.id, 'received', () => {
        throw new Error('Interrupted after acceptance');
      });
      await expect(incoming.ingestPayload(delivery, source)).rejects.toThrow(
        'Interrupted after acceptance',
      );

      const { manager, repositories: reopened } = await restart();
      const { attempt, childId } = await linkedAttempt(reopened, request.id);
      const child = await manager.ops.receive.get(childId);
      if (child?.state !== 'executing' || child.source?.type !== 'payment-request')
        throw new Error('Expected the linked payment request Receive');
      expect(child.source.requestOperationId).toBe(request.id);
      expect(child.source.requestId).toBe(request.requestId);
      expect(child.source.attemptId).toBe(attempt.id);
      expect(child.source.transport).toBe(source.transport);
      expect(child.source.transportMessageId).toBe(source.transportMessageId);
      expect(child.source.senderPubkey).toBe(source.senderPubkey);
      expect(child.source.memo).toBe(delivery.memo);
      expect(attempt.grossAmount.toString()).toBe(options.customUnit ? '7' : '8');
      expect(attempt.fee?.toString()).toBe(expectedFee);
      expect(attempt.netAmount?.toString()).toBe('7');
      expect(await spendable(manager)).toBe('0');

      wire.reconnect();
      await manager.paymentRequests.incoming.recovery.run();
      const replay = await manager.paymentRequests.incoming.ingestPayload(delivery, source);
      expect(replay.attempt.id).toBe(attempt.id);
      expect(replay.attempt.state).toBe('finalized');
      expect(wire.committed).toBe(1);
      expect(await spendable(manager)).toBe('7');
    }, 30000);
  });
}
