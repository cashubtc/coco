import { Amount } from '@cashu/cashu-ts';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { Repositories } from '../../repositories/index.ts';
import { overrideTransactions } from '../overrideTransactions.ts';
import { v3Id, v3Proofs, verifiesV3Swap } from '../../../adapter-tests/src/fixtures/v3.ts';
import { testMintKeypairs, testMintKeysetId } from '../fixtures/MintMetadata.ts';
import { preparedSend } from '../fixtures/SendOperation.ts';
import { ProofValidationError } from '../../models/Error.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import { applyRestoreResult } from '../../operations/restore/RestoreTransitions.ts';
import type { CoreProof } from '../../types.ts';

const mintUrl = 'https://mint.test';
const keysetId = 'old-keyset';
const proof: CoreProof = {
  mintUrl,
  id: keysetId,
  unit: 'sat',
  amount: Amount.from(8),
  secret: 'restored',
  C: 'signature',
  state: 'ready',
};

describe.each(['memory', 'sqlite'] as const)('Restore transactions (%s)', (adapter) => {
  let repositories: Repositories;
  let database: Database | undefined;
  beforeEach(async () => {
    if (adapter === 'sqlite') {
      database = new Database(':memory:');
      repositories = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
    } else repositories = new MemoryRepositories();
    await repositories.init();
  });
  afterEach(() => database?.close());
  describe('v3 spending authority', () => {
    const { bearer, receiver } = v3Proofs();
    const { spend_info: info, ...stripped } = bearer;
    const different = { ...bearer, spend_info: { ...info, K: bearer.secret } };

    function restore(proofs: CoreProof[], nextCounter = 50) {
      return new RepositoryCoreTransactionRunner(repositories).run((tx) =>
        tx.perform(applyRestoreResult, { mintUrl, keysetId: v3Id, proofs, nextCounter }),
      );
    }

    it('checks the Send plan and stored proof before deferring a restored output to Send recovery', async () => {
      const send = preparedSend('send', [proof], [bearer]);
      send.outputData!.send[0]!.spendInfo = info;
      await repositories.sendOperationRepository.create({ ...send, state: 'executing' });
      await expect(restore([different])).rejects.toThrow(ProofValidationError);
      await expect(restore([{ ...bearer, amount: Amount.from(4) }])).rejects.toThrow(
        ProofValidationError,
      );
      expect(await repositories.counterRepository.getCounter(mintUrl, v3Id)).toBeNull();
      expect((await restore([bearer])).inserted).toEqual([]);
      expect(
        await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret),
      ).toBeNull();

      const pending = { ...bearer, state: 'pending' as const };
      await repositories.proofRepository.saveProofs(mintUrl, [pending]);
      expect((await restore([bearer])).updated).toEqual([]);
      await expect(restore([{ ...bearer, C: receiver.C }], 60)).rejects.toThrow(
        ProofValidationError,
      );
      expect(await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret)).toEqual(
        pending,
      );
      expect((await repositories.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(50);
    });

    it('inserts, rechecks and promotes a verified pending proof without reusing any position', async () => {
      const pending = { ...bearer, state: 'pending' as const };
      expect((await restore([pending])).inserted).toEqual([pending]);
      expect((await restore([pending])).updated).toEqual([]);
      expect((await restore([bearer], 1)).updated).toEqual([bearer]);
      expect((await restore([bearer], 2)).inserted).toEqual([]);
      const [available] = await repositories.proofRepository.getAvailableProofs(mintUrl);
      expect(await verifiesV3Swap(available!)).toBe(true);
      expect((await repositories.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(50);
    });

    it('imports verified ready proofs and matches identical spending fields in any key order', async () => {
      expect((await restore([different])).inserted).toEqual([different]);
      const reordered = { ...bearer, spend_info: { K: bearer.secret, ...info } };
      expect(await restore([reordered])).toEqual({ inserted: [], updated: [], counter: undefined });
      expect(await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret)).toEqual(
        different,
      );
    });

    for (const state of ['ready', 'pending'] as const) {
      for (const [label, stored, incoming] of [
        ['stored missing', stripped, bearer],
        ['incoming missing', bearer, stripped],
        ['different disclosures', different, bearer],
      ] as const) {
        it(`rejects ${state} proof conflicts (${label}) without repairing or advancing`, async () => {
          const original = { ...stored, state };
          await repositories.proofRepository.saveProofs(mintUrl, [original]);
          await repositories.counterRepository.setCounter(mintUrl, v3Id, 20);
          await expect(restore([incoming])).rejects.toThrow(ProofValidationError);
          expect(
            await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret),
          ).toEqual(original);
          expect((await repositories.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(
            20,
          );
        });
      }
    }

    it('neither inserts nor promotes a ready proof when both sides lack authority', async () => {
      await expect(restore([stripped])).rejects.toThrow(ProofValidationError);
      expect(
        await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret),
      ).toBeNull();
      const pending = { ...stripped, state: 'pending' as const };
      await repositories.proofRepository.saveProofs(mintUrl, [pending]);
      await expect(restore([stripped])).rejects.toThrow(ProofValidationError);
      expect(await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret)).toEqual(
        pending,
      );
      expect(await repositories.counterRepository.getCounter(mintUrl, v3Id)).toBeNull();
    });

    it('does not accept an invalid disclosure just because it matches the stored row', async () => {
      for (const spend_info of [
        { k: '0'.repeat(64) },
        { k: 'f'.repeat(64) },
        { k: '1'.repeat(64) },
        { ...info, K: receiver.secret },
        { ...info, E: receiver.spend_info.E },
        { ...info, tree: [] },
        { ...info, u: '0'.repeat(64) },
      ]) {
        const candidate = { ...bearer, spend_info };
        const pending = { ...candidate, state: 'pending' as const };
        await repositories.proofRepository.saveProofs(mintUrl, [pending]);
        await expect(restore([candidate])).rejects.toThrow(ProofValidationError);
        expect(await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret)).toEqual(
          pending,
        );
        await repositories.proofRepository.deleteProofs(mintUrl, [bearer.secret]);
      }
    });

    it('rejects invalid keys and unverified spending conditions before changing a pending proof', async () => {
      const pending = { ...bearer, state: 'pending' as const };
      await repositories.proofRepository.saveProofs(mintUrl, [pending]);
      for (const spend_info of [
        {},
        { k: 'invalid' },
        { k: '0'.repeat(64) },
        { k: info.k },
        { ...info, E: receiver.spend_info.E },
        receiver.spend_info,
      ]) {
        // This is a different secret, so even the valid bearer scalar above must fail here.
        await expect(restore([bearer, { ...receiver, spend_info }])).rejects.toThrow(
          ProofValidationError,
        );
        expect(await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret)).toEqual(
          pending,
        );
        expect(
          await repositories.proofRepository.getProofBySecret(mintUrl, receiver.secret),
        ).toBeNull();
      }
      await expect(restore([{ ...receiver, state: 'pending', spend_info: info }])).rejects.toThrow(
        ProofValidationError,
      );
      expect(await repositories.counterRepository.getCounter(mintUrl, v3Id)).toBeNull();
    });

    it.each([{ usedByOperationId: 'send' }, { createdByOperationId: 'mint' }])(
      'retains a pending proof held by %o, even when a fresh scan reports it unspent',
      async (ownership) => {
        const original = { ...bearer, state: 'pending' as const, ...ownership };
        await repositories.proofRepository.saveProofs(mintUrl, [original]);
        expect((await restore([bearer])).updated).toEqual([]);
        await expect(restore([different])).rejects.toThrow(ProofValidationError);
        expect(await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret)).toEqual(
          original,
        );
      },
    );

    it.each(['saveCreated', 'reconcileIssued'] as const)(
      '%s refuses a different or stripped authority without resetting ownership',
      async (action) => {
        const runner = new RepositoryCoreTransactionRunner(repositories);
        const original = { ...bearer, createdByOperationId: 'mint', usedByOperationId: 'send' };
        const write = (...candidates: CoreProof[]) => {
          const proofs = candidates.map((proof) => ({ ...proof, createdByOperationId: 'mint' }));
          return runner.run(async (tx) => {
            if (action === 'saveCreated') await tx.proofs.saveCreated(mintUrl, proofs);
            else
              await tx.proofs.reconcileIssued({
                mintUrl,
                unit: 'sat',
                operationId: 'mint',
                proofs,
              });
          });
        };
        await expect(write(stripped)).rejects.toThrow(ProofValidationError);
        await repositories.proofRepository.saveProofs(mintUrl, [original]);
        await write(bearer);
        await expect(write(stripped)).rejects.toThrow(ProofValidationError);
        await expect(write(different)).rejects.toThrow(ProofValidationError);
        await expect(write(bearer, different)).rejects.toThrow(ProofValidationError);
        expect(await repositories.proofRepository.getProofBySecret(mintUrl, bearer.secret)).toEqual(
          original,
        );
      },
    );

    it('refuses to release or settle into ready value without a verified spending key', async () => {
      const runner = new RepositoryCoreTransactionRunner(repositories);
      const owned = { ...stripped, state: 'inflight' as const, usedByOperationId: 'send' };
      await repositories.proofRepository.saveProofs(mintUrl, [owned]);
      const input = { mintUrl, unit: 'sat', operationId: 'send', secrets: [owned.secret] };
      await expect(runner.run((tx) => tx.proofs.releaseUnsubmitted(input))).rejects.toThrow(
        ProofValidationError,
      );
      await expect(
        runner.run((tx) =>
          tx.proofs.settleSpend({
            ...input,
            state: 'inflight',
            outputs: [receiver],
          }),
        ),
      ).rejects.toThrow(ProofValidationError);
      expect(await repositories.proofRepository.getProofBySecret(mintUrl, owned.secret)).toEqual(
        owned,
      );
    });
  });

  it('adds discovered proofs without rewinding the durable high-water mark', async () => {
    await repositories.counterRepository.setCounter(mintUrl, keysetId, 30);
    const runner = new RepositoryCoreTransactionRunner(repositories);
    const result = await runner.run((tx) =>
      tx.perform(applyRestoreResult, {
        mintUrl,
        keysetId,
        proofs: [proof],
        nextCounter: 11,
      }),
    );
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toEqual({
      mintUrl,
      keysetId,
      counter: 30,
    });
    expect(await repositories.proofRepository.getProofBySecret(mintUrl, proof.secret)).toEqual(
      proof,
    );
    expect(result.inserted).toEqual([proof]);
    expect(result.counter).toBeUndefined();
  });
  it('rolls back proof inserts when advancing the counter fails', async () => {
    const failing = overrideTransactions(repositories, (work) =>
      repositories.withTransaction((scope) =>
        work({
          ...scope,
          counterRepository: {
            ...scope.counterRepository,
            getCounter: scope.counterRepository.getCounter.bind(scope.counterRepository),
            setCounter: async () => {
              throw new Error('counter write failed');
            },
          },
        }),
      ),
    );
    const runner = new RepositoryCoreTransactionRunner(failing);
    await expect(
      runner.run((tx) =>
        tx.perform(applyRestoreResult, {
          mintUrl,
          keysetId,
          proofs: [proof],
          nextCounter: 1,
        }),
      ),
    ).rejects.toThrow('counter write failed');
    expect(await repositories.proofRepository.getProofBySecret(mintUrl, proof.secret)).toBeNull();
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toBeNull();
  });
  it('reconciles only unowned pending proofs and is idempotent on repeat scans', async () => {
    const runner = new RepositoryCoreTransactionRunner(repositories);
    const owned = {
      ...proof,
      secret: 'owned',
      state: 'inflight' as const,
      usedByOperationId: 'send',
      createdByOperationId: 'mint',
    };
    await repositories.proofRepository.saveProofs(mintUrl, [owned]);
    const scan = {
      mintUrl,
      keysetId,
      nextCounter: 1,
      proofs: [
        { ...proof, state: 'pending' as const },
        { ...proof, secret: 'owned', state: 'ready' as const },
        { ...proof, secret: 'spent', state: 'spent' as const },
      ],
    };
    const restored = await runner.run((tx) => tx.perform(applyRestoreResult, scan));
    expect(restored.inserted.map((p) => p.state)).toEqual(['pending']);
    expect(await repositories.proofRepository.getAvailableProofs(mintUrl)).toEqual([]);
    expect(await repositories.proofRepository.getProofBySecret(mintUrl, 'owned')).toEqual(owned);
    const repeated = await runner.run((tx) => tx.perform(applyRestoreResult, scan));
    expect(repeated).toEqual({ inserted: [], updated: [], counter: undefined });
    const resolved = await runner.run((tx) =>
      tx.perform(applyRestoreResult, { ...scan, proofs: [proof] }),
    );
    expect(resolved.updated.map((p) => p.state)).toEqual(['ready']);
    expect(await repositories.proofRepository.getAvailableProofs(mintUrl)).toEqual([proof]);
    expect(await repositories.proofRepository.getProofBySecret(mintUrl, 'spent')).toBeNull();
  });
  it('preserves allocation made concurrently with applying an older scan', async () => {
    const activeId = testMintKeysetId();
    await repositories.keysetRepository.addKeyset({
      mintUrl,
      id: activeId,
      unit: 'sat',
      active: true,
      keypairs: testMintKeypairs,
      feePpk: 0,
    });
    await repositories.counterRepository.setCounter(mintUrl, activeId, 30);
    const allocator = new RepositoryCoreTransactionRunner(repositories);
    const restore = new RepositoryCoreTransactionRunner(repositories);
    await Promise.all([
      allocator.run((tx) =>
        tx.outputs.allocate({
          mintUrl,
          unit: 'sat',
          activeKeys: { id: activeId, unit: 'sat', keys: testMintKeypairs },
          policy: { allowV3: true },
          seed: new Uint8Array(64).fill(1),
          keepAmount: Amount.from(8),
          sendAmount: Amount.zero(),
        }),
      ),
      restore.run((tx) =>
        tx.perform(applyRestoreResult, {
          mintUrl,
          keysetId: activeId,
          proofs: [{ ...proof, id: activeId }],
          nextCounter: 11,
        }),
      ),
    ]);
    expect((await repositories.counterRepository.getCounter(mintUrl, activeId))?.counter).toBe(31);
  });

  it.each(['ready', 'spent'] as const)(
    'reconciles unowned pending proofs to %s while preserving either operation owner',
    async (state) => {
      const stored: CoreProof[] = [
        { ...proof, state: 'pending' },
        { ...proof, secret: 'used', state: 'pending', usedByOperationId: 'send' },
        { ...proof, secret: 'created', state: 'pending', createdByOperationId: 'mint' },
      ];
      await repositories.proofRepository.saveProofs(mintUrl, stored);
      const runner = new RepositoryCoreTransactionRunner(repositories);
      const result = await runner.run((tx) =>
        tx.perform(applyRestoreResult, {
          mintUrl,
          keysetId,
          nextCounter: 3,
          proofs: stored.map(({ secret }) => ({ ...proof, secret, state })),
        }),
      );
      expect(result.updated).toEqual([{ ...proof, state }]);
      for (const expected of [{ ...proof, state }, ...stored.slice(1)]) {
        expect(
          await repositories.proofRepository.getProofBySecret(mintUrl, expected.secret),
        ).toEqual(expected);
      }
    },
  );

  it('rolls back pending reconciliation and counter advancement on conflicting immutable data', async () => {
    await repositories.proofRepository.saveProofs(mintUrl, [
      { ...proof, state: 'pending' },
      { ...proof, secret: 'conflict', createdByOperationId: 'creator' },
    ]);
    const runner = new RepositoryCoreTransactionRunner(repositories);
    await expect(
      runner.run((tx) =>
        tx.perform(applyRestoreResult, {
          mintUrl,
          keysetId,
          nextCounter: 10,
          proofs: [proof, { ...proof, secret: 'conflict', amount: Amount.from(16) }],
        }),
      ),
    ).rejects.toThrow('Conflicting proof');
    expect(
      (await repositories.proofRepository.getProofBySecret(mintUrl, proof.secret))?.state,
    ).toBe('pending');
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toBeNull();
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid counter %s atomically',
    async (nextCounter) => {
      const runner = new RepositoryCoreTransactionRunner(repositories);
      await expect(
        runner.run((tx) =>
          tx.perform(applyRestoreResult, { mintUrl, keysetId, nextCounter, proofs: [proof] }),
        ),
      ).rejects.toThrow('Invalid restored output counter');
      expect(await repositories.proofRepository.getProofBySecret(mintUrl, proof.secret)).toBeNull();
    },
  );
});
