import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import type { Proof } from '@cashu/cashu-ts';
import { v3Id, v3Keys, v3Proofs, v3Signature } from '../../../adapter-tests/src/fixtures/v3.ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { MintRequestFn } from '../../infra/MintRequestProvider.ts';
import { MintOperationError, SendOperationConflictError } from '../../models/Error.ts';
import type { Repositories } from '../../repositories';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';
import { seedReceiveMint } from '../fixtures/ReceiveEnvironment.ts';
import { v3SendSession } from '../fixtures/V3Swap.ts';

const { bearer } = v3Proofs();
const { mintUrl, unit } = bearer;
const noSeed = async (): Promise<Uint8Array> => {
  throw new Error('Seed unavailable');
};

async function pending(repo: Repositories, request: MintRequestFn) {
  await repo.init();
  await seedReceiveMint(repo);
  await repo.keysetRepository.addKeyset({
    mintUrl,
    unit,
    id: v3Id,
    active: true,
    feePpk: 0,
    keypairs: v3Keys.keys,
  });
  await repo.proofRepository.saveProofs(mintUrl, [bearer]);
  const session = v3SendSession(repo, request, async () => new Uint8Array(64).fill(1));
  const { id } = await session.api.prepare({ mintUrl, amount: bearer.amount });
  await session.api.execute(id);
  return { ...session, id };
}

it('resumes an unsigned reclaim after a failed authorization commit and replays its exact Swap across SQLite restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'send-reclaim-'));
  const path = join(dir, 'wallet.sqlite');
  let database = new Database(path);
  const open = () => new SqlStorageRepositories({ database: new SqliteDb({ database }) });
  let repo = open();
  try {
    const swaps: string[] = [];
    const persisted: unknown[] = [];
    const request: MintRequestFn = async <T>({
      endpoint,
      requestBody,
    }: Parameters<MintRequestFn>[0]) => {
      const body = parseRequestBody(requestBody)!;
      if (endpoint.endsWith('/checkstate'))
        return { states: (body.Ys as string[]).map((Y) => ({ Y, state: 'UNSPENT' })) } as T;
      if (!endpoint.endsWith('/swap')) throw new Error('Unexpected request');
      persisted.push((await repo.sendOperationRepository.getById(id))?.reclaimData);
      swaps.push(typeof requestBody === 'string' ? requestBody : JSON.stringify(body));
      if (swaps.length === 1) throw new Error('Lost request');
      return { signatures: (body.outputs as { B_: string }[]).map((o) => v3Signature(o.B_)) } as T;
    };
    const { api, id } = await pending(repo, request);
    async function restart() {
      database.close();
      database = new Database(path);
      repo = open();
      await repo.init();
      return v3SendSession(repo, request, noSeed).api;
    }

    database.exec(`CREATE TRIGGER interrupt BEFORE UPDATE ON coco_cashu_send_operations
      WHEN OLD.state='rolling_back' AND NEW.state='rolling_back'
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    await expect(api.reclaim(id)).rejects.toThrow('interrupted');
    database.exec('DROP TRIGGER interrupt');
    const allocated = await api.get(id);
    expect(allocated?.state).toBe('rolling_back');
    expect(allocated?.reclaimData?.inputWitnesses).toBeUndefined();
    const counter = await repo.counterRepository.getCounter(mintUrl, v3Id);
    expect(counter?.counter).toBe(1);
    expect(swaps).toHaveLength(0);

    const first = await restart();
    await first.recovery.run();
    const authorized = await first.get(id);
    expect(authorized?.state).toBe('rolling_back');
    expect(authorized?.reclaimData?.outputData).toEqual(allocated?.reclaimData?.outputData);
    expect(swaps).toHaveLength(1);
    const wire = JSON.parse(swaps[0]!).inputs[0] as Proof;
    expect(wire.witness).toBeTruthy();
    expect(wire.witness).toBe(authorized?.reclaimData?.inputWitnesses?.[bearer.secret]);
    expect(persisted).toEqual([authorized!.reclaimData]);
    expect(swaps[0]).not.toMatch(/spend_info|spendInfo|secretKey|dleq/);
    const input = await repo.proofRepository.getProofBySecret(mintUrl, bearer.secret);
    expect(input?.witness).toBeUndefined();
    expect(input?.state).toBe('inflight');
    expect(input?.usedByOperationId).toBe(id);

    const second = await restart();
    await second.recovery.run();
    await second.recovery.run();
    expect((await second.get(id))?.state).toBe('rolled_back');
    expect(swaps).toHaveLength(2);
    expect(swaps[1]).toBe(swaps[0]!);
    expect(persisted[1]).toEqual(persisted[0]);
    expect(await repo.counterRepository.getCounter(mintUrl, v3Id)).toEqual(counter);
    expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(1);
    const spent = await repo.proofRepository.getProofBySecret(mintUrl, bearer.secret);
    expect(spent?.state).toBe('spent');
    expect(spent?.usedByOperationId).toBeUndefined();
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('finalizes the Send when the recipient won the race with a signed v3 reclaim', async () => {
  const repo = new MemoryRepositories();
  const rejection = new MintOperationError(11001, 'Token already spent');
  const swaps: unknown[] = [];
  const request: MintRequestFn = async <T>({
    endpoint,
    requestBody,
  }: Parameters<MintRequestFn>[0]) => {
    const body = parseRequestBody(requestBody)!;
    if (endpoint.endsWith('/swap')) {
      swaps.push(body);
      throw rejection;
    }
    if (endpoint.endsWith('/checkstate'))
      return { states: (body.Ys as string[]).map((Y) => ({ Y, state: 'SPENT' })) } as T;
    if (endpoint.endsWith('/restore')) return { outputs: [], signatures: [] } as T;
    throw new Error('Unexpected request');
  };
  const { api, id, eventBus } = await pending(repo, request);
  const events: string[] = [];
  for (const name of ['send:finalized', 'send:rolled-back', 'receive-op:finalized'] as const)
    eventBus.on(name, () => {
      events.push(name);
    });
  await expect(api.reclaim(id)).rejects.toBe(rejection);
  expect(swaps).toMatchObject([{ inputs: [{ witness: expect.any(String) }] }]);
  const claimed = await api.get(id);
  expect(claimed?.state).toBe('finalized');
  expect(claimed?.reclaimData).toBeUndefined();
  expect(events).toEqual(['send:finalized']);
  expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toEqual([]);
});

it.each(['competing recovery', 'changed allocation', 'incomplete witnesses'])(
  'rejects stale authorization before submitting the reclaim (%s)',
  async (change) => {
    const repo = new MemoryRepositories();
    const swaps: Proof[] = [];
    const request: MintRequestFn = async <T>({
      endpoint,
      requestBody,
    }: Parameters<MintRequestFn>[0]) => {
      const body = parseRequestBody(requestBody)!;
      if (endpoint.endsWith('/checkstate'))
        return { states: (body.Ys as string[]).map((Y) => ({ Y, state: 'UNSPENT' })) } as T;
      if (endpoint.endsWith('/swap')) swaps.push(...(body.inputs as Proof[]));
      throw new Error('connection lost');
    };
    const { api, id, eventBus } = await pending(repo, request);
    const transaction = repo.withTransaction.bind(repo);
    // Interleave after allocation, just before the authorization transaction.
    eventBus.once('counter:updated', () => {
      repo.withTransaction = async (work) => {
        repo.withTransaction = transaction;
        if (change === 'competing recovery') {
          await v3SendSession(repo, request, noSeed).api.recovery.run();
        } else {
          const allocated = await repo.sendOperationRepository.getById(id);
          if (!allocated?.reclaimData) throw new Error('Expected a reclaim allocation');
          // Change the request without incrementing its revision.
          if (change === 'changed allocation')
            allocated.reclaimData.outputData.keep[0]!.blindingFactor = '01';
          else allocated.reclaimData.inputWitnesses = {};
          await repo.sendOperationRepository.update(allocated);
        }
        return transaction(work);
      };
    });
    await expect(api.reclaim(id)).rejects.toBeInstanceOf(SendOperationConflictError);
    const stored = await api.get(id);
    expect(stored?.state).toBe('rolling_back');
    if (change === 'competing recovery') {
      expect(swaps).toHaveLength(1);
      expect(swaps[0]!.witness).toBeTruthy();
      expect(swaps[0]!.witness).toBe(stored?.reclaimData?.inputWitnesses?.[bearer.secret]);
    } else {
      if (change === 'incomplete witnesses') {
        // A present but corrupt map must never cause a new signature or a submission.
        await v3SendSession(repo, request, noSeed).api.recovery.run();
        expect((await api.get(id))?.reclaimData?.inputWitnesses).toEqual({});
      } else {
        expect(stored?.reclaimData?.inputWitnesses).toBeUndefined();
      }
      expect(swaps).toHaveLength(0);
    }
    expect((await repo.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(1);
  },
);
