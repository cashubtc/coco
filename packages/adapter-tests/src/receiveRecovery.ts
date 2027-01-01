import type { Manager } from '@cashu/coco-core';
import type { Repositories } from '@cashu/coco-core/adapter';
import type { IntegrationTestOptions, IntegrationTestRunner } from './integration.ts';
import {
  afterDeliveryRecorded,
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

  async function receiver(interruption?: Interruption) {
    const payload = await wallets.fundedPayload();
    const { open, repositories, restart } = await wallets.createWallet();
    const manager = await open();
    await manager.mint.addMint(mintUrl, { trusted: true });
    const wire = observeMint(interruption);
    return { manager, repositories, payload, wire, restart: () => restart(manager) };
  }

  async function paymentRequest(interruption?: Interruption) {
    const wallet = await receiver(interruption);
    const incoming = wallet.manager.paymentRequests.incoming;
    const request = await incoming.create({
      requestId: wallet.payload.id,
      amount: 7,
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
      const attempts = repositories.paymentRequestReceiveAttemptRepository;
      const update = attempts.update.bind(attempts);
      // Interrupt after the real adapter commits the link, before any follow-up write.
      attempts.update = async (attempt) => {
        await update(attempt);
        if (attempt.receiveOperationId) {
          attempts.update = update;
          throw new Error('Interrupted after child link');
        }
      };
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
      afterDeliveryRecorded(repositories, request.id, () => {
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
