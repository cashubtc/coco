import { Database } from 'bun:sqlite';
import { Amount } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { SendOpsApi } from '../../api/SendOpsApi.ts';
import type { Repositories } from '../../repositories/index.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { createSendEnvironmentForRepositories } from '../fixtures/SendEnvironment.ts';
import { testMintKeysetId } from '../fixtures/MintMetadata.ts';

// Caller-delivered observations and interrupted local state cannot be arranged through a real mint
// notification on demand. Supply evidence directly to the owning coordinator with real persistence.
describe.each(['memory', 'sqlite'] as const)(
  'Send proof observation coordinator (%s)',
  (adapter) => {
    let database: Database | undefined;
    afterEach(() => {
      database?.close();
      database = undefined;
    });

    async function setup() {
      const repositories: Repositories =
        adapter === 'memory'
          ? new MemoryRepositories()
          : new SqlStorageRepositories({
              database: new SqliteDb({ database: (database = new Database(':memory:')) }),
            });
      await repositories.init();
      const { service: send, eventBus } = await createSendEnvironmentForRepositories(repositories);
      const ops = new SendOpsApi(send);
      const mintUrl = 'https://mint.test';
      const id = testMintKeysetId();
      await repositories.proofRepository.saveProofs(
        mintUrl,
        ['first', 'last'].map((secret) => ({
          mintUrl,
          id,
          unit: 'sat',
          secret,
          C: `C-${secret}`,
          amount: Amount.from(1),
          state: 'ready' as const,
        })),
      );
      const prepared = await ops.prepare({ mintUrl, amount: 2 });
      await ops.execute(prepared.id);
      return {
        ops,
        eventBus,
        repositories,
        send,
        mintUrl,
        operationId: prepared.id,
      };
    }

    it('atomically applies the last observation and completion without any background owners', async () => {
      const { ops, eventBus, repositories, send, mintUrl, operationId } = await setup();
      const finalizations: string[] = [];
      eventBus.on('send:finalized', ({ operationId }) => {
        finalizations.push(operationId);
      });
      const committedTogether: Promise<unknown>[] = [];
      eventBus.on('proofs:state-changed', ({ secrets }) => {
        if (!secrets.includes('last')) return;
        committedTogether.push(
          Promise.all([
            ops.get(operationId),
            repositories.proofRepository.getProofBySecret(mintUrl, 'last'),
          ]),
        );
      });
      await send.applyProofStateObservation(operationId, ['first']);
      expect((await ops.get(operationId))?.state).toBe('pending');
      expect((await repositories.proofRepository.getProofBySecret(mintUrl, 'first'))?.state).toBe(
        'spent',
      );
      await send.applyProofStateObservation(operationId, ['last']);
      await send.applyProofStateObservation(operationId, ['last']);
      expect(await Promise.all(committedTogether)).toMatchObject([
        [{ state: 'finalized' }, { state: 'spent' }],
      ]);
      expect(finalizations).toEqual([operationId]);
      expect(
        (await repositories.proofRepository.getProofBySecret(mintUrl, 'last'))?.usedByOperationId,
      ).toBeUndefined();
    });

    it('reconciles persisted complete evidence and leaves partial evidence pending', async () => {
      const { ops, repositories, send, mintUrl, operationId } = await setup();
      await repositories.proofRepository.setProofState(mintUrl, ['first'], 'spent');
      await send.advancePendingOperation(operationId);
      expect((await ops.get(operationId))?.state).toBe('pending');
      await repositories.proofRepository.setProofState(mintUrl, ['last'], 'spent');
      await send.advancePendingOperation(operationId);
      await send.advancePendingOperation(operationId);
      expect((await ops.get(operationId))?.state).toBe('finalized');
    });
  },
);
