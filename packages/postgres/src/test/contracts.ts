import {
  runRepositoryTransactionContract,
  runKeypairAllocationContract,
  runAuthSessionRepositoryContract,
  runKeysetRepositoryContract,
  runProofRepositoryContract,
  runMintOperationRepositoryContract,
  runMintQuoteRepositoryContract,
  runPaymentRequestReceiveRepositoryContract,
  runReceiveOperationRepositoryContract,
  runSendOperationRepositoryContract,
  runMeltOperationRepositoryContract,
  runMeltQuoteRepositoryContract,
  runMintSwapPersistenceContract,
  runBatchMintPersistenceContract,
  runBatchMintHistoryContract,
  createBatchMintFixtures,
} from '@cashu/coco-adapter-tests';
import { describe, it, expect } from 'bun:test';
import { PostgresRepositories, type PostgresDatabase, type PostgresValue } from '../index.ts';
import { useRepositories, type Driver } from './harness.ts';

export function runContracts(driver: Driver) {
  const runner = {
    describe,
    it: (name: string, work: () => Promise<void> | void) => it(name, work, 15000),
    expect,
  };
  const factories = useRepositories(driver);
  runRepositoryTransactionContract(
    {
      ...factories,
      testConcurrentRootOperationIsolation: true,
      testWriterOwnershipAtEntry: true,
    },
    runner,
  );
  runKeypairAllocationContract(factories, runner);
  runAuthSessionRepositoryContract(factories, runner);
  runKeysetRepositoryContract(factories, runner);
  runProofRepositoryContract(factories, runner);
  runMintOperationRepositoryContract(factories, runner);
  runMintQuoteRepositoryContract(factories, runner);
  runPaymentRequestReceiveRepositoryContract(factories, runner);
  runReceiveOperationRepositoryContract(factories, runner);
  runSendOperationRepositoryContract(factories, runner);
  runMeltOperationRepositoryContract(factories, runner);
  runMeltQuoteRepositoryContract(factories, runner);
  runMintSwapPersistenceContract(factories, runner);
  runBatchMintPersistenceContract(factories, runner);
  runBatchMintHistoryContract(factories, runner);
  describe('Batch Mint read consistency', () => {
    for (const state of ['finalized', 'failed'] as const) {
      it(`keeps ordered members when an in-flight batch becomes ${state} during a read`, async () => {
        const { repositories, database, dispose } = await factories.createRepositories();
        try {
          const fixtures = createBatchMintFixtures('concurrent');
          const repository = repositories.batchMint.operationRepository;
          await repository.create(fixtures.executing);

          // Commit on a second connection between selecting the batch and loading its members.
          // Racing two pool acquisitions would allow the update to finish before the first read.
          let updated = false;
          const reader: PostgresDatabase = {
            ...database,
            transaction(work, options) {
              return database.transaction(
                (tx) =>
                  work({
                    async query<Row>(sql: string, params?: readonly PostgresValue[]) {
                      const result = await tx.query<Row>(sql, params);
                      if (!updated && sql.includes('coco_cashu_batch_mint_operations')) {
                        await repository.update(fixtures[state]);
                        updated = true;
                      }
                      return result;
                    },
                  }),
                options,
              );
            },
          };
          const { schema, guc, walletId } = repositories;
          const readRoot = new PostgresRepositories({ database: reader, schema, guc, walletId });
          const listed = await readRoot.batchMint.operationRepository.listInFlight();
          expect(updated).toBe(true);
          expect(listed).toHaveLength(1);
          expect(listed[0]?.members).toEqual(
            [...fixtures.executing.members].sort((a, b) => a.ordinal - b.ordinal),
          );
          expect((await repository.getById(fixtures.executing.id))?.state).toBe(state);
        } finally {
          await dispose();
        }
      });
    }
  });
}
