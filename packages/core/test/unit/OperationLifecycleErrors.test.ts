import { Database } from 'bun:sqlite';
import { Amount } from '@cashu/cashu-ts';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import {
  initializeCoco,
  OperationNotFoundError,
  OperationStateError,
  type Manager,
} from '../../index.ts';
import { testMintInfo, testMintKeypairs, testMintKeysetId } from '../fixtures/MintMetadata.ts';

describe('Operation lifecycle errors', () => {
  const mintUrl = 'https://mint.test';
  const unit = 'sat';
  const amount = Amount.from(8);
  let database: Database;
  let repo: SqlStorageRepositories;
  let coco: Manager;

  beforeEach(async () => {
    database = new Database(':memory:');
    repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
    coco = await initializeCoco({
      repo,
      seedGetter: async () => new Uint8Array(64).fill(1),
      watchers: {
        mintOperationWatcher: { disabled: true },
        proofStateWatcher: { disabled: true },
        meltQuoteWatcher: { disabled: true },
      },
      processors: {
        mintOperationProcessor: { disabled: true },
        meltSettlementProcessor: { disabled: true },
        mintSwapOperationProcessor: { disabled: true },
      },
    });
  });
  afterEach(async () => {
    await coco?.dispose();
    database.close();
  });

  // One exact proof lets both workflows prepare locally and the Send execute without a swap.
  async function storeSpendableProof() {
    const id = testMintKeysetId(unit);
    const now = Math.floor(Date.now() / 1000);
    await repo.mintRepository.addNewMint({
      mintUrl,
      name: 'Test Mint',
      trusted: true,
      createdAt: now,
      updatedAt: now,
      mintInfo: {
        ...testMintInfo,
        nuts: {
          ...testMintInfo.nuts,
          '5': {
            methods: [
              { method: 'bolt11', method_name: 'bolt11', unit, min_amount: 1, max_amount: 1000 },
            ],
            disabled: false,
          },
        },
      },
    });
    await repo.keysetRepository.addKeyset({
      mintUrl,
      id,
      unit,
      active: true,
      feePpk: 0,
      keypairs: testMintKeypairs,
    });
    await repo.proofRepository.saveProofs(mintUrl, [
      {
        mintUrl,
        id,
        unit,
        amount,
        secret: 'input',
        C: testMintKeypairs['8'],
        state: 'ready',
      },
    ]);
  }

  it('identifies the missing operation on each public execute command', async () => {
    for (const operationType of ['mint', 'melt', 'send', 'receive'] as const) {
      const rejection = coco.ops[operationType].execute('missing');
      await expect(rejection).rejects.toBeInstanceOf(OperationNotFoundError);
      await expect(rejection).rejects.toMatchObject({ operationType, operationId: 'missing' });
    }
  });

  it('reports the quote blocking Melt execution and keeps its input reserved', async () => {
    await storeSpendableProof();
    const now = Math.floor(Date.now() / 1000);
    const quote = await repo.meltQuoteRepository.upsertMeltQuote({
      mintUrl,
      method: 'bolt11',
      unit,
      amount,
      fee_reserve: Amount.zero(),
      quoteId: 'quote',
      quote: 'quote',
      request: 'invoice',
      expiry: now + 600,
      state: 'UNPAID',
      createdAt: now,
      updatedAt: now,
    });
    const melt = await coco.ops.melt.prepare({
      quote: { mintUrl, method: 'bolt11', quoteId: quote.quoteId },
    });
    await repo.meltQuoteRepository.upsertMeltQuote({ ...quote, state: 'PENDING' });
    const rejection = coco.ops.melt.execute(melt.id);
    await expect(rejection).rejects.toBeInstanceOf(OperationStateError);
    await expect(rejection).rejects.toMatchObject({
      operationType: 'melt',
      operationId: melt.id,
      state: 'prepared',
      expectedStates: ['prepared'],
      quoteState: 'PENDING',
    });
    expect((await coco.ops.melt.get(melt.id))?.state).toBe('prepared');
    expect(await repo.proofRepository.getProofBySecret(mintUrl, 'input')).toMatchObject({
      state: 'ready',
      usedByOperationId: melt.id,
    });
  });

  it('rejects a stale cancel and leaves the executed Send pending', async () => {
    await storeSpendableProof();
    const send = await coco.ops.send.prepare({ mintUrl, amount: { amount, unit } });
    // Execute after cancel reads its prepared snapshot and before the service reloads it.
    const read = repo.sendOperationRepository.getById.bind(repo.sendOperationRepository);
    repo.sendOperationRepository.getById = async (id) => {
      repo.sendOperationRepository.getById = read;
      const snapshot = await read(id);
      await coco.ops.send.execute(id);
      return snapshot;
    };
    const rejection = coco.ops.send.cancel(send.id);
    await expect(rejection).rejects.toBeInstanceOf(OperationStateError);
    await expect(rejection).rejects.toMatchObject({
      operationType: 'send',
      operationId: send.id,
      state: 'pending',
      expectedStates: ['prepared'],
    });
    expect((await coco.ops.send.get(send.id))?.state).toBe('pending');
  });
});
