import { Amount } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { KeypairDerivation } from '../../keypairs/KeypairDerivation.ts';
import type {
  ExecutingMintOperation,
  PendingMintOperation,
} from '../../operations/mint/MintOperation.ts';
import type { Repositories } from '../../repositories/index.ts';
import { RepositoryTransactionConflictError } from '../../repositories/RepositoryTransactionError.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import {
  RepositoryCoreTransactionRunner,
  type CoreTransaction,
} from '../../transactions/CoreTransaction.ts';
import {
  prepareMint,
  beginMintExecution,
  applyMintResult,
  failMint,
  deferMintRecovery,
} from '../../operations/mint/MintTransitions.ts';
import type { PrepareMintInput } from '../../operations/mint/MintTransitionTypes.ts';
import { defineTransition } from '../../transactions/Transition.ts';
import { deserializeOutputData } from '../../utils.ts';
import { overrideTransactions } from '../overrideTransactions.ts';
import { testMintInfo, testMintKeypairs, testMintKeysetId } from '../fixtures/MintMetadata.ts';
import {
  mintQuoteFromBolt11Fixture,
  mintQuoteFromBolt12Fixture,
  mintQuoteFromOnchainFixture,
} from '../normalizedMintQuoteFixtures.ts';

const mintUrl = 'https://mint.test';
const keysetId = testMintKeysetId();
const quoteKey = {
  publicKeyHex: '02'.padEnd(66, '1'),
  secretKey: new Uint8Array(32),
  purpose: 'nut20_mint_quote' as const,
};
const methods = ['bolt11', 'bolt12', 'onchain'] as const;
function input(
  operationId = 'mint-1',
  method: PrepareMintInput['method'] = 'bolt11',
): PrepareMintInput {
  return {
    operationId,
    mintUrl,
    method,
    quoteId: method,
    amount: Amount.from(8),
    unit: 'sat',
    activeKeys: { id: keysetId, unit: 'sat', keys: testMintKeypairs },
    seed: new Uint8Array(64).fill(1),
    now: 1000,
  };
}
function proofs(operation: PendingMintOperation | ExecutingMintOperation) {
  return deserializeOutputData(operation.outputData).keep.map((output) => ({
    id: output.blindedMessage.id,
    amount: output.blindedMessage.amount,
    secret: new TextDecoder().decode(output.secret),
    C: testMintKeypairs['1'],
  }));
}

describe.each(['memory', 'sqlite'] as const)('Mint transitions (%s)', (adapter) => {
  let repositories: Repositories;
  let database: Database | undefined;
  let runner: RepositoryCoreTransactionRunner;
  beforeEach(async () => {
    if (adapter === 'sqlite') {
      database = new Database(':memory:');
      repositories = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
    } else repositories = new MemoryRepositories();
    await repositories.init();
    await repositories.mintRepository.addNewMint({
      mintUrl,
      name: 'Test',
      trusted: true,
      mintInfo: {
        ...testMintInfo,
        nuts: {
          ...testMintInfo.nuts,
          '4': {
            disabled: false,
            methods: methods.map((method) => ({
              method,
              unit: 'sat',
              method_name: method,
              min_amount: 1,
              max_amount: 1000,
            })),
          },
        },
      },
      createdAt: 1000,
      updatedAt: 1000,
    });
    await repositories.keysetRepository.addKeyset({
      mintUrl,
      id: keysetId,
      unit: 'sat',
      keypairs: testMintKeypairs,
      active: true,
      feePpk: 0,
    });
    await repositories.keyRingRepository.setPersistedKeyPair(quoteKey);
    await repositories.mintQuoteRepository.upsertMintQuote(
      mintQuoteFromBolt11Fixture(mintUrl, {
        quote: 'bolt11',
        request: 'lnbc1test',
        amount: Amount.from(8),
        unit: 'sat',
        state: 'PAID',
        expiry: 1,
      }),
    );
    await repositories.mintQuoteRepository.upsertMintQuote(
      mintQuoteFromBolt12Fixture(mintUrl, {
        quote: 'bolt12',
        request: 'lno1test',
        amount: Amount.from(20),
        unit: 'sat',
        pubkey: quoteKey.publicKeyHex,
        amount_paid: Amount.from(8),
        amount_issued: Amount.zero(),
        expiry: 1,
      }),
    );
    await repositories.mintQuoteRepository.upsertMintQuote(
      mintQuoteFromOnchainFixture(mintUrl, {
        quote: 'onchain',
        request: 'bc1qtest',
        unit: 'sat',
        pubkey: quoteKey.publicKeyHex,
        amount_paid: Amount.from(8),
        amount_issued: Amount.zero(),
        expiry: 1,
      }),
    );
    runner = new RepositoryCoreTransactionRunner(repositories);
  });
  afterEach(() => database?.close());

  async function checkedInput(id: string, method: PrepareMintInput['method']) {
    const plan = input(id, method);
    if (method === 'bolt11') return plan;
    const quote = (await repositories.mintQuoteRepository.getMintQuote(mintUrl, method, method))!;
    return { ...plan, check: { quote, finalizedAmount: Amount.zero() } };
  }

  it('rejects missing or changed accounting and local issuance before allocation', async () => {
    const plan = await checkedInput('first', 'bolt12');
    const { quote } = plan.check!;
    for (const check of [
      undefined,
      { quote: { ...quote, amountPaid: Amount.from(10) }, finalizedAmount: Amount.zero() },
      { quote, finalizedAmount: Amount.from(1) },
    ]) {
      const admit = runner.run((tx) => tx.perform(prepareMint, { ...plan, check }));
      await expect(admit).rejects.toMatchObject({ reason: 'insufficient_balance' });
    }
    expect(await repositories.mintOperationRepository.getPending()).toEqual([]);
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toBeNull();
  });

  async function executing(method: PrepareMintInput['method'] = 'bolt11', id = 'mint-1') {
    const plan = await checkedInput(id, method);
    await runner.run((tx) => tx.perform(prepareMint, plan));
    const result = await runner.run((tx) =>
      tx.perform(beginMintExecution, { operationId: id, now: 2000 }),
    );
    if (result.operation.state !== 'executing') throw new Error('Expected executing operation');
    return result.operation;
  }

  it.each([...methods])(
    'prepares and finalizes %s with exact outputs and stable timestamps',
    async (method) => {
      const operation = await executing(method);
      const quoteBefore = await repositories.mintQuoteRepository.getMintQuote(
        mintUrl,
        method,
        method,
      );
      const result = await runner.run((tx) =>
        tx.perform(applyMintResult, { operation, proofs: proofs(operation), now: 3000 }),
      );
      expect(result.operation.state).toBe('finalized');
      expect((await repositories.mintOperationRepository.getById(operation.id))?.updatedAt).toBe(
        3000,
      );
      expect(
        (await repositories.proofRepository.getProofsByOperationId(mintUrl, operation.id)).length,
      ).toBe(1);
      expect(await repositories.mintQuoteRepository.getMintQuote(mintUrl, method, method)).toEqual(
        quoteBefore,
      );
    },
  );

  it('composes two mints and key allocation in one transaction, then rolls all of them back', async () => {
    const otherMint = 'https://other.test';
    const original = (await repositories.mintRepository.findMintByUrl(mintUrl))!;
    await repositories.mintRepository.addNewMint({ ...original, mintUrl: otherMint });
    await repositories.keysetRepository.addKeyset({
      mintUrl: otherMint,
      id: keysetId,
      unit: 'sat',
      keypairs: testMintKeypairs,
      active: true,
      feePpk: 0,
    });
    const quote = (await repositories.mintQuoteRepository.getMintQuote(
      mintUrl,
      'bolt11',
      'bolt11',
    ))!;
    await repositories.mintQuoteRepository.upsertMintQuote({ ...quote, mintUrl: otherMint });
    const keyInput = await new KeypairDerivation(async () => new Uint8Array(64)).prepare('p2pk');
    const work = defineTransition<void, void>(async (tx) => {
      await tx.keypairs.allocate(keyInput);
      await tx.perform(prepareMint, input('destination'));
      await tx.perform(prepareMint, { ...input('other'), mintUrl: otherMint });
    });
    await expect(
      runner.run(async (tx) => {
        await tx.perform(work);
        throw new Error('parent failed');
      }),
    ).rejects.toThrow('parent failed');
    expect(await repositories.mintOperationRepository.getById('destination')).toBeNull();
    expect(await repositories.mintOperationRepository.getById('other')).toBeNull();
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toBeNull();
    expect(await repositories.counterRepository.getCounter(otherMint, keysetId)).toBeNull();
    expect(await repositories.keyRingRepository.getAllPersistedKeyPairs('p2pk')).toEqual([]);
    await runner.run((tx) => tx.perform(work));
    expect((await repositories.mintOperationRepository.getById('destination'))?.state).toBe(
      'pending',
    );
    expect((await repositories.mintOperationRepository.getById('other'))?.state).toBe('pending');
  });

  it('rolls back an allocation when operation persistence fails and publishes no partial state', async () => {
    const failing = new RepositoryCoreTransactionRunner(
      overrideTransactions(repositories, (work) =>
        repositories.withTransaction((scope) => {
          scope.mintOperationRepository.create = async () => {
            throw new Error('write failed');
          };
          return work(scope);
        }),
      ),
    );
    await expect(failing.run((tx) => tx.perform(prepareMint, input()))).rejects.toThrow(
      'write failed',
    );
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toBeNull();
    expect(await repositories.mintOperationRepository.getById('mint-1')).toBeNull();
    expect((await runner.run((tx) => tx.perform(prepareMint, input()))).changed).toBe(true);
  });

  it('rolls back proofs with finalization and retains the executing reservation', async () => {
    const operation = await executing('bolt12');
    await expect(
      runner.run(async (tx) => {
        await tx.perform(applyMintResult, { operation, proofs: proofs(operation), now: 3000 });
        throw new Error('parent failed');
      }),
    ).rejects.toThrow('parent failed');
    expect(
      await repositories.proofRepository.getProofsByOperationId(mintUrl, operation.id),
    ).toEqual([]);
    expect((await repositories.mintOperationRepository.getById(operation.id))?.state).toBe(
      'executing',
    );
    await expect(
      runner.run((tx) => tx.perform(prepareMint, input('sibling', 'bolt12'))),
    ).rejects.toMatchObject({ reason: 'quote_busy' });
  });

  it('rejects mismatched output proofs and stale operation results without persisting candidates', async () => {
    const operation = await executing();
    await expect(
      runner.run((tx) =>
        tx.perform(applyMintResult, {
          operation,
          proofs: [{ ...proofs(operation)[0]!, secret: 'unrelated' }],
          now: 3000,
        }),
      ),
    ).rejects.toThrow('allocated outputs');
    await expect(
      runner.run((tx) =>
        tx.perform(applyMintResult, {
          operation: { ...operation, quoteId: 'other' },
          proofs: proofs(operation),
          now: 3000,
        }),
      ),
    ).rejects.toThrow('persisted request');
    expect(
      await repositories.proofRepository.getProofsByOperationId(mintUrl, operation.id),
    ).toEqual([]);
  });

  it('rejects a changed or missing signature position on settlement and recovery', async () => {
    const operation = { ...(await executing('bolt12')), startingAmountIssued: Amount.zero() };
    await repositories.mintOperationRepository.update(operation);
    for (const startingAmountIssued of [undefined, Amount.from(3)]) {
      const stale = { ...operation, startingAmountIssued };
      const input = { operation: stale, now: 3000 };
      await expect(
        runner.run((tx) => tx.perform(applyMintResult, { ...input, proofs: proofs(operation) })),
      ).rejects.toThrow('persisted request');
      await expect(runner.run((tx) => tx.perform(deferMintRecovery, input))).rejects.toThrow(
        'persisted request',
      );
      const failure = { reason: 'stale', observedAt: input.now };
      await expect(runner.run((tx) => tx.perform(failMint, { ...input, failure }))).rejects.toThrow(
        'persisted request',
      );
    }
    expect(await repositories.proofRepository.getAllReadyProofs()).toHaveLength(0);
    expect(await repositories.mintOperationRepository.getById(operation.id)).toEqual(operation);
  });

  it('enrolls the whole transition: caught validation poisons the outer transaction', async () => {
    const keyInput = await new KeypairDerivation(async () => new Uint8Array(64)).prepare('p2pk');
    await expect(
      runner.run(async (tx) => {
        await tx.keypairs.allocate(keyInput);
        await tx
          .perform(prepareMint, { ...input(), amount: Amount.from(7) })
          .catch(() => undefined);
      }),
    ).rejects.toThrow('does not match requested amount');
    expect(await repositories.keyRingRepository.getAllPersistedKeyPairs('p2pk')).toEqual([]);
  });

  it('drains a dropped transition promise and rejects a captured scope after commit', async () => {
    let captured!: CoreTransaction;
    let perform!: CoreTransaction['perform'];
    await runner.run(async (tx) => {
      captured = tx;
      perform = tx.perform;
      void tx.perform(prepareMint, input());
    });
    expect((await repositories.mintOperationRepository.getById('mint-1'))?.state).toBe('pending');
    await expect(captured.perform(prepareMint, input('late'))).rejects.toThrow();
    await expect(perform(prepareMint, input('late-captured'))).rejects.toThrow();
    expect(await repositories.mintOperationRepository.getById('late')).toBeNull();
    expect(await repositories.mintOperationRepository.getById('late-captured')).toBeNull();
  });

  it('retries the entire allocation with unchanged operation identity and outputs', async () => {
    let attempts = 0;
    const outputs: unknown[] = [];
    const retrying = new RepositoryCoreTransactionRunner(
      overrideTransactions(repositories, (work) =>
        repositories.withTransaction(async (scope) => {
          const result = await work(scope);
          outputs.push(await scope.mintOperationRepository.getById('mint-1'));
          if (++attempts === 1) throw new RepositoryTransactionConflictError('retry');
          return result;
        }),
      ),
    );
    await retrying.run((tx) => tx.perform(prepareMint, input()));
    expect(attempts).toBe(2);
    expect(outputs[0]).toEqual(outputs[1]);
    expect((await repositories.counterRepository.getCounter(mintUrl, keysetId))?.counter).toBe(1);
  });

  it('chooses one preparation across runners even when the quote could fund both', async () => {
    const otherRunner = new RepositoryCoreTransactionRunner(repositories);
    const first = { ...(await checkedInput('first', 'onchain')), amount: Amount.from(4) };
    const second = { ...first, operationId: 'second' };
    const results = await Promise.allSettled([
      runner.run((tx) => tx.perform(prepareMint, first)),
      otherRunner.run((tx) => tx.perform(prepareMint, second)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({
      reason: 'quote_busy',
    });
    const winner = results.find((r) => r.status === 'fulfilled')!.value.operation;
    expect(await repositories.mintOperationRepository.getPending()).toEqual([winner]);
    expect((await repositories.counterRepository.getCounter(mintUrl, keysetId))?.counter).toBe(1);
    expect(
      (
        await runner.run((tx) =>
          tx.perform(prepareMint, winner.id === first.operationId ? first : second),
        )
      ).changed,
    ).toBe(false);
  });

  it('ignores late duplicate settlement after a new operation takes the quote', async () => {
    const operation = await executing('onchain');
    const quotes = repositories.mintQuoteRepository;
    const finalize = () =>
      runner.run((tx) =>
        tx.perform(applyMintResult, { operation, proofs: proofs(operation), now: 3000 }),
      );
    expect((await finalize()).changed).toBe(true);
    const quote = (await quotes.getMintQuoteById(operation))!;
    const funded = { ...quote, amountPaid: Amount.from(16), amountIssued: operation.amount };
    await quotes.upsertMintQuote(funded);
    const next = {
      ...input('next', 'onchain'),
      check: { quote: funded, finalizedAmount: operation.amount },
    };
    await runner.run((tx) => tx.perform(prepareMint, next));
    expect((await finalize()).changed).toBe(false);
    await expect(
      runner.run((tx) => tx.perform(prepareMint, { ...next, operationId: 'third' })),
    ).rejects.toMatchObject({ reason: 'quote_busy' });
    expect((await repositories.mintOperationRepository.getPending()).map((op) => op.id)).toEqual([
      'next',
    ]);
  });

  it('revalidates trust and quote-key ownership inside preparation', async () => {
    await repositories.mintRepository.setMintTrusted(mintUrl, false);
    await expect(runner.run((tx) => tx.perform(prepareMint, input()))).rejects.toThrow(
      'not trusted',
    );
    await repositories.mintRepository.setMintTrusted(mintUrl, true);
    await repositories.keyRingRepository.deletePersistedKeyPair(
      quoteKey.publicKeyHex,
      'nut20_mint_quote',
    );
    const locked = await checkedInput('locked', 'bolt12');
    await expect(runner.run((tx) => tx.perform(prepareMint, locked))).rejects.toThrow(
      'Missing NUT-20',
    );
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toBeNull();
  });

  it('keeps ambiguous recovery reserved and prevents late recovery from replacing finalization', async () => {
    const operation = await executing('bolt12');
    await runner.run((tx) =>
      tx.perform(deferMintRecovery, { operation, error: 'timeout', now: 3000 }),
    );
    expect((await repositories.mintOperationRepository.getById(operation.id))?.state).toBe(
      'executing',
    );
    await runner.run((tx) =>
      tx.perform(applyMintResult, { operation, proofs: proofs(operation), now: 4000 }),
    );
    await runner.run((tx) =>
      tx.perform(deferMintRecovery, { operation, error: 'late timeout', now: 5000 }),
    );
    const failed = await runner.run((tx) =>
      tx.perform(failMint, {
        operation,
        failure: { reason: 'late failure', observedAt: 5000 },
        now: 5000,
      }),
    );
    expect(failed.changed).toBe(false);
    expect((await repositories.mintOperationRepository.getById(operation.id))?.state).toBe(
      'finalized',
    );
  });
  it('reuses a prepared child ID without allocating again and rejects a different intent', async () => {
    const prepared = await runner.run((tx) => tx.perform(prepareMint, input('child')));
    const repeated = await runner.run((tx) =>
      tx.perform(prepareMint, { ...input('child'), now: 2000 }),
    );
    expect(repeated.changed).toBe(false);
    expect(repeated.operation.outputData).toEqual(prepared.operation.outputData);
    expect((await repositories.counterRepository.getCounter(mintUrl, keysetId))?.counter).toBe(1);
    await expect(
      runner.run((tx) => tx.perform(prepareMint, input('child', 'bolt12'))),
    ).rejects.toThrow('different intent');
  });

  it('preserves already-spent output proofs when settling a legacy executing operation', async () => {
    const operation = await executing();
    const saved = proofs(operation).map((proof) => ({
      ...proof,
      mintUrl,
      unit: 'sat',
      state: 'spent' as const,
      createdByOperationId: operation.id,
      usedByOperationId: 'later-send',
    }));
    await repositories.proofRepository.saveProofs(mintUrl, saved);
    await runner.run((tx) => tx.perform(applyMintResult, { operation, proofs: [], now: 3000 }));
    expect(
      await repositories.proofRepository.getProofsByOperationId(mintUrl, operation.id),
    ).toEqual(saved);
  });

  it('rejects duplicate remote candidates without recording local issuance', async () => {
    const operation = await executing();
    const candidate = proofs(operation)[0]!;
    await expect(
      runner.run((tx) =>
        tx.perform(applyMintResult, { operation, proofs: [candidate, candidate], now: 3000 }),
      ),
    ).rejects.toThrow('duplicate');
    expect((await repositories.mintOperationRepository.getById(operation.id))?.state).toBe(
      'executing',
    );
  });

  describe('retired output keysets', () => {
    const replacementId = testMintKeysetId('sat', { input_fee_ppk: 100 });
    const setActive = (id: string, active: boolean, feePpk = 0) =>
      repositories.keysetRepository.addKeyset({
        mintUrl,
        id,
        unit: 'sat',
        keypairs: testMintKeypairs,
        active,
        feePpk,
      });

    it.each([...methods])(
      'fails a claimable pending %s Mint on an inactive keyset and allows preparing a fresh operation',
      async (method) => {
        const plan = await checkedInput('mint-1', method);
        const prepared = await runner.run((tx) => tx.perform(prepareMint, plan));
        await setActive(keysetId, false);
        await setActive(replacementId, true, 100);

        const result = await runner.run((tx) =>
          tx.perform(beginMintExecution, { operationId: 'mint-1', now: 2000 }),
        );

        expect(result.changed).toBe(true);
        expect(result.operation.state).toBe('failed');
        if (result.operation.state !== 'failed') throw new Error('Expected failed');
        expect(result.operation.terminalFailure?.code).toBe('output_keyset_inactive');
        expect(result.operation.outputData).toEqual(prepared.operation.outputData);
        expect((await repositories.counterRepository.getCounter(mintUrl, keysetId))?.counter).toBe(
          1,
        );

        const fresh = await runner.run((tx) =>
          tx.perform(prepareMint, {
            ...plan,
            operationId: 'mint-2',
            activeKeys: { id: replacementId, unit: 'sat', keys: testMintKeypairs },
            now: 3000,
          }),
        );
        expect(fresh.changed).toBe(true);
        expect(fresh.operation.state).toBe('pending');
        expect(fresh.operation.outputData.keep[0]?.blindedMessage.id).toBe(replacementId);
      },
    );

    it('advances a pending Mint whose quote is already complete to restore-only executing with outputs intact', async () => {
      const prepared = await runner.run((tx) => tx.perform(prepareMint, input('mint-complete')));
      await repositories.mintQuoteRepository.upsertMintQuote(
        mintQuoteFromBolt11Fixture(mintUrl, {
          quote: 'bolt11',
          request: 'lnbc1test',
          amount: Amount.from(8),
          unit: 'sat',
          state: 'ISSUED',
          amount_paid: Amount.from(8),
          amount_issued: Amount.from(8),
          expiry: 9999999999,
        }),
      );
      await setActive(keysetId, false);

      const result = await runner.run((tx) =>
        tx.perform(beginMintExecution, { operationId: 'mint-complete', now: 2000 }),
      );

      expect(result.changed).toBe(true);
      expect(result.restoreOnly).toBe(true);
      expect(result.operation.state).toBe('executing');
      expect(result.operation).not.toHaveProperty('startingAmountIssued');
      expect(result.operation.state === 'executing' && result.operation.outputData).toEqual(
        prepared.operation.outputData,
      );
    });
  });
});
