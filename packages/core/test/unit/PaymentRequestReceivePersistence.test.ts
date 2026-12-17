import { Amount } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { ensureSchemaUpTo } from '../../../sql-storage/src/schema.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { PaymentRequestReceiveAttempt } from '../../operations/paymentRequestReceive/PaymentRequestReceiveOperation.ts';
import { PaymentRequestReceiveService } from '../../services/PaymentRequestReceiveService.ts';
import { PaymentRequestReceiveTransportHandlerProvider } from '../../infra/handlers/paymentRequestReceive/index.ts';
import type { PaymentRequestReceiveAttemptRepository } from '../../repositories/index.ts';
import {
  createReceiveEnvironment,
  receiveMint,
  receiveToken,
  receivedCoreProofs,
} from '../fixtures/ReceiveEnvironment.ts';
import { createMintServiceForMetadata } from '../fixtures/MintMetadataRefresh.ts';

function makeParent(
  env: Awaited<ReturnType<typeof createReceiveEnvironment>>,
  attempts = env.repositories.paymentRequestReceiveAttemptRepository,
) {
  return new PaymentRequestReceiveService(
    env.transactionRunner,
    env.repositories.paymentRequestReceiveOperationRepository,
    attempts,
    env.buildService(),
    env.repositories.receiveOperationRepository,
    createMintServiceForMetadata(env.repositories),
    new PaymentRequestReceiveTransportHandlerProvider(),
  );
}

// Use the real child gateway so an in-memory init draft cannot masquerade as a persisted child.
describe('Payment Request Receive child persistence', () => {
  it.each(['claim', 'recovery'])(
    'resumes one durable prepared child after a failed %s link',
    async (path) => {
      const env = await createReceiveEnvironment();
      const repositories = env.repositories;
      const attempts = repositories.paymentRequestReceiveAttemptRepository;
      let failLinks = true;
      let receivedCheckpoint: PaymentRequestReceiveAttempt | undefined;
      const faultyAttempts: PaymentRequestReceiveAttemptRepository = {
        create: (attempt) => {
          receivedCheckpoint = attempt;
          return attempts.create(attempt);
        },
        update: async (attempt) => {
          if (failLinks && attempt.state === 'receiving') throw new Error('Child link failed');
          return attempts.update(attempt);
        },
        getById: (id) => attempts.getById(id),
        getByRequestOperationId: (id) => attempts.getByRequestOperationId(id),
        getByState: (state) => attempts.getByState(state),
        getByRequestIdAndPayloadHash: (id, hash) => attempts.getByRequestIdAndPayloadHash(id, hash),
        getByPayloadHash: (id, hash) => attempts.getByPayloadHash(id, hash),
        getByTransportMessageId: (id) => attempts.getByTransportMessageId(id),
        getByReceiveOperationId: (id) => attempts.getByReceiveOperationId(id),
        delete: (id) => attempts.delete(id),
      };
      const parent = makeParent(env, faultyAttempts);
      const operation = await parent.create({
        amount: { amount: Amount.from(7), unit: 'sat' },
        mints: [receiveMint],
        requestId: 'request',
        singleUse: true,
      });
      const payload = { ...receiveToken(), id: 'request', unit: 'sat' };
      if (path === 'recovery') {
        env.loadSeed.mockRejectedValueOnce(new Error('Seed temporarily unavailable'));
        await expect(parent.claimPayload(operation.id, payload)).rejects.toThrow();
        // Restart from the persisted payload checkpoint, before child preparation began.
        if (!receivedCheckpoint) throw new Error('Expected persisted payload');
        await attempts.delete(receivedCheckpoint.id);
        await attempts.create({ ...receivedCheckpoint, state: 'validating' });
        await parent.recoverPendingAttempts();
      } else {
        await expect(parent.claimPayload(operation.id, payload)).rejects.toThrow(
          'Child link failed',
        );
      }
      const [attempt] = await attempts.getByRequestOperationId(operation.id);
      expect(attempt?.state).toBe('validating');
      const child = await repositories.receiveOperationRepository.getByPaymentRequestAttemptId(
        attempt!.id,
      );
      expect(child?.state).toBe('prepared');
      expect(env.remote.receive).not.toHaveBeenCalled();
      failLinks = false;
      await makeParent(env).recoverPendingAttempts();
      const recovered = (await attempts.getById(attempt!.id))!;
      expect(recovered.state).toBe('finalized');
      expect(recovered.receiveOperationId).toBe(child!.id);
      const finalized = (await env.service.getOperation(child!.id))!;
      expect(finalized.state).toBe('finalized');
      if (finalized.state !== 'finalized' || child?.state !== 'prepared')
        throw new Error('Expected completed Receive');
      expect(finalized.outputData).toEqual(child.outputData);
      expect((await repositories.proofRepository.getAvailableProofs(receiveMint)).length).toBe(
        receivedCoreProofs(finalized).length,
      );
      expect(env.remote.receive).toHaveBeenCalledTimes(1);
    },
  );
});

// Fixed hashes of the same 8 sat payload with the mint URL as stored by each version.
const canonicalHash = '0ca55044d2a779b5ce3b2df5ed10b505f6b05e9a717dcf99fa646cf2779a5fb1';
const legacyHash = 'ab741be1262c060eaa2ea81974a13add29d6043d6f5478af6d4d5d582d252eba';
const legacyDoubleSlashHash = 'bcc17ca3bca80ba8d93c0eda7d164afe0ef535b496da87f6e0e46cc14e3e5787';

function payment(mint: string) {
  return { ...receiveToken(8), id: 'request', unit: 'sat', mint };
}

describe('Payment request replay after mint URL normalization', () => {
  it.each([{ singleUse: true }, { singleUse: false }])(
    'deduplicates a legacy payload without a message id (singleUse=$singleUse)',
    async ({ singleUse }) => {
      const env = await createReceiveEnvironment();
      const attempts = env.repositories.paymentRequestReceiveAttemptRepository;
      const parent = makeParent(env);
      const operation = await parent.create({ amount: 8, requestId: 'request', singleUse });
      const payload = payment(`${receiveMint}//`);
      const first = await parent.ingestPayload(payload);
      expect(first.attempt).toMatchObject({
        state: 'finalized',
        mintUrl: receiveMint,
        payloadHash: canonicalHash,
      });
      // Reproduce a migrated attempt whose discarded payload can no longer be rehashed.
      await attempts.update({ ...first.attempt, payloadHash: legacyHash });

      const replay = await parent.ingestPayload(payload);
      expect(replay.operation.state).toBe(singleUse ? 'completed' : 'active');
      expect(replay.attempt.id).toBe(first.attempt.id);
      expect(replay.receiveOperation?.state).toBe('finalized');
      expect((await parent.claimPayload(operation, payload)).attempt.id).toBe(first.attempt.id);
      expect(await attempts.getByRequestOperationId(operation.id)).toHaveLength(1);
      expect(env.remote.receive).toHaveBeenCalledTimes(1);
    },
  );
});

describe('Payment request receive across SQLite migration 047', () => {
  let database: Database;
  let repositories: SqlStorageRepositories;

  beforeEach(async () => {
    database = new Database(':memory:');
    const db = new SqliteDb({ database });
    await ensureSchemaUpTo(db, '047_canonicalize_mint_urls');
    repositories = new SqlStorageRepositories({ database: db });
  });

  afterEach(() => database.close());

  async function migrateFinalizedMessage(suffix: string, payloadHash: string) {
    const env = await createReceiveEnvironment(repositories);
    const parent = makeParent(env);
    const operation = await parent.create({ amount: 8, requestId: 'request' });
    const source = { transport: 'inband' as const, transportMessageId: 'message' };
    const payload = payment(receiveMint + suffix);
    const { attempt } = await parent.ingestPayload(payload, source);
    expect(attempt.payload).toBeUndefined();
    await repositories.paymentRequestReceiveAttemptRepository.update({
      ...attempt,
      mintUrl: payload.mint.slice(0, -1),
      payloadHash,
    });
    await repositories.init();

    return { env, parent, operation, attempt, payload, source };
  }

  it.each([
    { suffix: '//', payloadHash: legacyHash },
    { suffix: '///', payloadHash: legacyDoubleSlashHash },
  ])('recognizes the original transport message for $suffix', async ({ suffix, payloadHash }) => {
    const { env, parent, operation, attempt, payload, source } = await migrateFinalizedMessage(
      suffix,
      payloadHash,
    );
    const replay = await parent.ingestPayload(JSON.stringify(payload), source);
    expect(replay.attempt).toMatchObject({
      id: attempt.id,
      state: 'finalized',
      mintUrl: receiveMint,
      payloadHash,
    });
    expect((await parent.claimPayload(operation, payload, source)).attempt.id).toBe(attempt.id);
    expect(env.remote.receive).toHaveBeenCalledTimes(1);
  });

  it('accepts a corrected mint URL but rejects changed content on the same message id', async () => {
    const { env, parent, operation, attempt, source } = await migrateFinalizedMessage(
      '//',
      legacyHash,
    );
    const canonical = payment(receiveMint);
    expect((await parent.ingestPayload(canonical, source)).attempt.id).toBe(attempt.id);
    expect((await parent.claimPayload(operation, canonical, source)).attempt.id).toBe(attempt.id);
    const changed = { ...canonical, memo: 'different' };
    await expect(parent.ingestPayload(changed, source)).rejects.toThrow(
      'belongs to a different payload',
    );
    await expect(parent.claimPayload(operation, changed, source)).rejects.toThrow(
      'belongs to a different payload',
    );
    expect(env.remote.receive).toHaveBeenCalledTimes(1);
  });

  async function recoverAttempt(state: 'received' | 'validating', memo?: string) {
    const env = await createReceiveEnvironment(repositories);
    const parent = makeParent(env);
    const operation = await parent.create({
      amount: 8,
      requestId: 'request',
      mints: [receiveMint],
    });
    const attempts = repositories.paymentRequestReceiveAttemptRepository;
    const payload = payment(`${receiveMint}/`);
    await attempts.create({
      id: 'attempt',
      requestOperationId: operation.id,
      requestId: payload.id,
      transport: 'inband',
      mintUrl: payload.mint,
      unit: payload.unit,
      grossAmount: Amount.from(8),
      state,
      payloadHash: legacyHash,
      payload: { ...payload, memo },
      createdAt: 1000,
      updatedAt: 1000,
    });
    await repositories.init();
    expect((await attempts.getById('attempt'))?.payload?.mint).toBe(payload.mint);

    await parent.recoverPendingAttempts();
    const recovered = await attempts.getById('attempt');
    return { env, recovered };
  }

  it('rejects a stored payload whose content no longer matches its legacy hash', async () => {
    const { env, recovered } = await recoverAttempt('validating', 'changed');
    expect(recovered).toMatchObject({
      state: 'rejected',
      error: 'Stored payment request payload hash mismatch',
    });
    expect(env.remote.receive).not.toHaveBeenCalled();
  });

  it.each(['received', 'validating'] as const)(
    'recovers a %s attempt with its stored mint and finalizes at the canonical mint',
    async (state) => {
      const { env, recovered } = await recoverAttempt(state);
      expect(recovered).toMatchObject({
        state: 'finalized',
        mintUrl: receiveMint,
        payloadHash: legacyHash,
      });
      expect(
        await repositories.receiveOperationRepository.getByPaymentRequestAttemptId('attempt'),
      ).toMatchObject({
        state: 'finalized',
        mintUrl: receiveMint,
      });
      expect(env.remote.receive).toHaveBeenCalledTimes(1);
    },
  );
});
