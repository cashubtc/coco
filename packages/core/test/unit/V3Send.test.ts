import type { Proof } from '@cashu/cashu-ts';
import { expect, it, mock } from 'bun:test';
import { v3Id, v3Keys, v3Proofs, v3Signature } from '../../../adapter-tests/src/fixtures/v3.ts';
import type { MintRequestFn } from '../../infra/MintRequestProvider.ts';
import { MintOperationError, SendOperationConflictError } from '../../models/Error.ts';
import {
  RepositoryTransactionConflictError,
  type RepositoryTransactionScope,
} from '../../repositories';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import type { CoreProof } from '../../types.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';
import { receiveKeys, seedReceiveMint } from '../fixtures/ReceiveEnvironment.ts';
import { v3SendSession } from '../fixtures/V3Swap.ts';

const { bearer, receiver } = v3Proofs();
const { mintUrl } = bearer;
const seed = async () => new Uint8Array(64).fill(3);

class InterleavedRepositories extends MemoryRepositories {
  beforeNext?: () => Promise<void>;
  onCommit?: (scope: RepositoryTransactionScope) => Promise<void>;

  override async withTransaction<T>(work: (scope: RepositoryTransactionScope) => Promise<T>) {
    const before = this.beforeNext;
    this.beforeNext = undefined;
    await before?.();
    return super.withTransaction(async (scope) => {
      const result = await work(scope);
      await this.onCommit?.(scope);
      return result;
    });
  }
}

async function setup(input: CoreProof = { ...bearer, witness: 'stale' }) {
  const repo = new InterleavedRepositories();
  await repo.init();
  await seedReceiveMint(repo);
  await repo.keysetRepository.addKeyset({
    id: v3Id,
    mintUrl,
    unit: 'sat',
    active: true,
    feePpk: 0,
    keypairs: v3Keys.keys,
  });
  await repo.proofRepository.saveProofs(mintUrl, [input]);
  const swaps: Proof[][] = [];
  const mint = { state: 'UNSPENT', fail: false, retired: false };
  const request: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
    const body = parseRequestBody(options.requestBody)!;
    if (options.endpoint.endsWith('/checkstate'))
      return { states: (body.Ys as string[]).map((Y) => ({ Y, state: mint.state })) } as T;
    if (!options.endpoint.endsWith('/swap')) throw new Error('Unexpected request');
    swaps.push(body.inputs as Proof[]);
    if (mint.retired) throw new MintOperationError(12002, 'Keyset is inactive');
    if (mint.fail) throw new Error(bearer.spend_info.k);
    return { signatures: (body.outputs as { B_: string }[]).map((o) => v3Signature(o.B_)) } as T;
  };
  const log = mock(() => {});
  const logger = { debug: log, info: log, warn: log, error: log };
  return { repo, swaps, mint, request, log, ...v3SendSession(repo, request, seed, logger) };
}

// Both sessions must see the same persisted revision before either acquires the claim.
async function recoverTogether(repo: MemoryRepositories, request: MintRequestFn) {
  const observed = Promise.withResolvers<void>();
  let checks = 0;
  const simultaneous: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
    const result = await request<T>(options);
    if (options.endpoint.endsWith('/checkstate')) {
      if (++checks === 2) observed.resolve();
      await observed.promise;
    }
    return result;
  };
  const recover = () => v3SendSession(repo, simultaneous, seed).api.recovery.run();
  await Promise.all([recover(), recover()]);
}

it.each(['direct', 'swap'])(
  'rejects receiver-keyed inputs before a %s reservation',
  async (mode) => {
    const forceSwap = mode === 'swap';
    const { repo, swaps, api } = await setup({
      ...receiver,
      spend_info: { ...receiver.spend_info, ...bearer.spend_info },
    });
    await expect(api.prepare({ mintUrl, amount: 8, forceSwap })).rejects.toThrow('bearer');
    expect(swaps).toHaveLength(0);
    expect(await repo.proofRepository.getReservedProofs()).toHaveLength(0);
    expect(await repo.counterRepository.getCounter(mintUrl, v3Id)).toBeNull();
  },
);

it.each(['revision', 'input', 'send', 'keep', 'cancel'] as const)(
  'refuses a concurrent change during Send authorization (%s)',
  async (change) => {
    const { api, repo, request, swaps } = await setup();
    const prepared = await api.prepare({ mintUrl, amount: 3 });
    const counter = await repo.counterRepository.getCounter(mintUrl, v3Id);
    repo.beforeNext = async () => {
      if (change === 'cancel') return v3SendSession(repo, request, seed).api.cancel(prepared.id);
      if (change === 'input') {
        const proof = await repo.proofRepository.getProofBySecret(mintUrl, bearer.secret);
        if (!proof) throw new Error('Missing input');
        await repo.proofRepository.deleteProofs(mintUrl, [proof.secret]);
        return repo.proofRepository.saveProofs(mintUrl, [{ ...proof, C: 'changed' }]);
      }
      if (change === 'revision') prepared.revision = 1;
      else prepared.outputData![change].reverse();
      await repo.sendOperationRepository.update(prepared);
    };
    await expect(api.execute(prepared.id)).rejects.toBeInstanceOf(SendOperationConflictError);
    expect(swaps).toHaveLength(0);
    expect((await api.get(prepared.id))?.state).toBe(
      change === 'cancel' ? 'rolled_back' : 'prepared',
    );
    expect(await repo.counterRepository.getCounter(mintUrl, v3Id)).toEqual(counter);
  },
);

it.each(['live', 'concurrent recovery', 'untrusted', 'reactivated', 'pending', 'spent'] as const)(
  'rechecks a retired unsigned reclaim before replacement (%s)',
  async (scenario) => {
    const { api, repo, request, swaps, eventBus, mint } = await setup();
    // The v3 proof can still be spent while only the legacy output keyset is active.
    const legacy = (await repo.keysetRepository.getKeysetById(mintUrl, receiveKeys))!;
    const active = (await repo.keysetRepository.getKeysetById(mintUrl, v3Id))!;
    await repo.keysetRepository.updateKeyset({ ...active, active: false });
    const prepared = await api.prepare({ mintUrl, amount: 8 });
    await api.execute(prepared);
    const rotate = async () => {
      await repo.keysetRepository.updateKeyset({ ...legacy, active: false });
      await repo.keysetRepository.updateKeyset(active);
    };
    eventBus.once('counter:updated', () => {
      repo.beforeNext = async () => {
        await rotate();
        if (scenario !== 'live') throw new Error('interrupted');
      };
    });
    if (scenario === 'live') await api.reclaim(prepared.id);
    else {
      await expect(api.reclaim(prepared.id)).rejects.toThrow('interrupted');
      const unsigned = await api.get(prepared.id);
      expect(unsigned?.reclaimData?.outputData.witnesses).toBeNull();
      if (scenario === 'concurrent recovery') await recoverTogether(repo, request);
      else {
        if (scenario === 'untrusted') await repo.mintRepository.setMintTrusted(mintUrl, false);
        if (scenario === 'pending') mint.state = 'PENDING';
        if (scenario === 'spent') mint.state = 'SPENT';
        const restart = v3SendSession(repo, request, async () => {
          // The old plan becomes eligible again between preflight and allocation.
          if (scenario === 'reactivated') await repo.keysetRepository.updateKeyset(legacy);
          return seed();
        });
        await restart.api.recovery.run();
        if (scenario === 'spent') {
          // The transport rejects Restore. The unsigned plan rules out a reclaim submission.
          expect((await api.get(prepared.id))?.state).toBe('finalized');
          expect((await repo.proofRepository.getProofBySecret(mintUrl, bearer.secret))?.state).toBe(
            'spent',
          );
        } else expect(await api.get(prepared.id)).toEqual(unsigned);
        expect(swaps).toHaveLength(0);
        expect(await repo.counterRepository.getCounter(mintUrl, v3Id)).toBeNull();
        expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(0);
        return;
      }
    }
    const recovered = await api.get(prepared.id);
    expect(recovered?.state).toBe('rolled_back');
    expect(swaps).toHaveLength(1);
    const witness = recovered?.reclaimData?.outputData.witnesses?.[0];
    if (!witness) throw new Error('Missing replacement authorization');
    expect(swaps[0]![0]!.witness).toBe(witness);
    expect((await repo.counterRepository.getCounter(mintUrl, receiveKeys))?.counter).toBe(1);
    expect((await repo.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(1);
    expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toMatchObject([{ id: v3Id }]);
  },
);

it.each(['send', 'reclaim'] as const)(
  'commits one %s witness across storage retries before dispatch',
  async (kind) => {
    const { api, repo, swaps, log } = await setup();
    const prepared = await api.prepare({ mintUrl, amount: 8, forceSwap: kind === 'send' });
    if (kind === 'reclaim') await api.execute(prepared);
    expect(prepared.outputData?.witnesses).toBeUndefined();
    let attempted: string | null | undefined;
    repo.onCommit = async (scope) => {
      const op = await scope.sendOperationRepository.getById(prepared.id);
      if (!op || op.state === 'init') throw new Error('Missing Send');
      const plan = kind === 'send' ? op.outputData : op.reclaimData?.outputData;
      if (!plan || plan.witnesses === null) return;
      attempted = plan.witnesses?.[0];
      expect(plan.witnesses).toEqual([expect.any(String)]);
      expect(swaps).toHaveLength(0);
      repo.onCommit = undefined;
      throw new RepositoryTransactionConflictError();
    };
    if (kind === 'send') await api.execute(prepared);
    else await api.reclaim(prepared.id);
    expect(attempted).toBeTruthy();
    expect(attempted).not.toBe('stale');
    expect(swaps).toMatchObject([[{ witness: attempted }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(bearer.spend_info.k);
    expect(JSON.stringify(log.mock.calls)).not.toContain(String(attempted));
    expect((await api.get(prepared.id))?.state).toBe(kind === 'send' ? 'pending' : 'rolled_back');
  },
);

it('recovers a reclaim interrupted between allocation and authorization without a new counter or seed', async () => {
  const { api, repo, swaps, request } = await setup();
  const prepared = await api.prepare({ mintUrl, amount: 8 });
  await api.execute(prepared);
  repo.onCommit = async (scope) => {
    const op = await scope.sendOperationRepository.getById(prepared.id);
    if (op?.reclaimData?.outputData.witnesses !== null) throw new Error('interrupted');
  };
  await expect(api.reclaim(prepared.id)).rejects.toThrow('interrupted');
  expect(swaps).toHaveLength(0);
  const plan = (await api.get(prepared.id))!.reclaimData!.outputData;
  expect(plan.witnesses).toBeNull();
  repo.onCommit = undefined;
  const recovery = v3SendSession(repo, request, async () => {
    throw new Error('no seed');
  }).api;
  await recovery.recovery.run();
  expect((await recovery.get(prepared.id))?.state).toBe('rolled_back');
  expect(swaps).toHaveLength(1);
  expect((await repo.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(1);
  const available = await repo.proofRepository.getAvailableProofs(mintUrl);
  expect(available.map((proof) => proof.spend_info)).toEqual([plan.keep[0]!.spendInfo]);
});

it.each(['send', 'reclaim'] as const)(
  'retains a rejected %s replay after rotation and blocks missing or invalid witnesses',
  async (kind) => {
    const { api, repo, mint, swaps, log } = await setup();
    const prepared = await api.prepare({ mintUrl, amount: 8, forceSwap: kind === 'send' });
    mint.state = 'PENDING';
    mint.fail = true;
    if (kind === 'send') await expect(api.execute(prepared)).rejects.toThrow();
    else {
      await api.execute(prepared);
      await expect(api.reclaim(prepared.id)).rejects.toThrow();
    }
    await api.recovery.run();
    expect(swaps).toHaveLength(1);
    // A replay rejection after rotation cannot disprove the first submission.
    const active = (await repo.keysetRepository.getKeysetById(mintUrl, v3Id))!;
    await repo.keysetRepository.updateKeyset({ ...active, active: false });
    mint.retired = true;
    mint.state = 'UNSPENT';
    await api.recovery.run();
    expect(swaps).toEqual([swaps[0]!, swaps[0]!]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(bearer.spend_info.k);
    const saved = await api.get(prepared.id);
    if (!saved || saved.state === 'init') throw new Error('Missing Send');
    const plan = kind === 'send' ? saved.outputData : saved.reclaimData?.outputData;
    if (!plan?.witnesses) throw new Error('Missing committed witnesses');
    mint.fail = false;
    mint.retired = false;
    const wrongSignature = JSON.stringify({ signatures: ['00'.repeat(64)] });
    for (const invalid of [[null], [], undefined, ['malformed'], [wrongSignature]]) {
      plan.witnesses = invalid;
      await repo.sendOperationRepository.update(saved);
      await api.recovery.run();
      expect(swaps).toHaveLength(2);
    }
    if (kind === 'reclaim') {
      await repo.sendOperationRepository.update({ ...saved, reclaimData: undefined });
      await api.recovery.run();
      expect(swaps).toHaveLength(2);
      expect((await repo.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(1);
    }
    expect((await api.get(prepared.id))?.state).toBe(
      kind === 'send' ? 'executing' : 'rolling_back',
    );
    expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(0);
    expect(await repo.counterRepository.getCounter(mintUrl, receiveKeys)).toBeNull();
  },
);

it('retains a spent Send on duplicate Restore evidence and lets one session recover it', async () => {
  const { api, repo, request, swaps, mint } = await setup();
  const prepared = await api.prepare({ mintUrl, amount: 8, forceSwap: true });
  mint.fail = true;
  await expect(api.execute(prepared)).rejects.toThrow();
  const saved = await api.get(prepared.id);
  if (saved?.state !== 'executing' || !saved.outputData) throw new Error('Missing Send');
  await repo.sendOperationRepository.update({
    ...saved,
    outputData: { ...saved.outputData, witnesses: undefined },
  });
  mint.state = 'SPENT';
  let restores = 0;
  const restore: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
    if (!options.endpoint.endsWith('/restore')) return request<T>(options);
    const body = parseRequestBody(options.requestBody)!;
    const [output] = body.outputs as { B_: string }[];
    const signature = v3Signature(output!.B_);
    if (++restores === 1)
      return { outputs: [output, output], signatures: [signature, signature] } as T;
    mint.state = 'UNSPENT';
    return { outputs: [output], signatures: [signature] } as T;
  };
  await v3SendSession(repo, restore, seed).api.recovery.run();
  expect((await api.get(prepared.id))?.state).toBe('executing');
  expect(await repo.proofRepository.getReservedProofs()).toHaveLength(1);
  await recoverTogether(repo, restore);
  expect(restores).toBe(2);
  expect(swaps).toHaveLength(1);
  expect((await api.get(prepared.id))?.state).toBe('pending');
  expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(0);
});

it.each(['revision', 'output'] as const)(
  'rejects a changed reclaim %s before committing witnesses',
  async (change) => {
    const { api, repo, swaps } = await setup();
    const prepared = await api.prepare({ mintUrl, amount: 8 });
    await api.execute(prepared);
    repo.onCommit = async () => {
      repo.onCommit = undefined;
      repo.beforeNext = async () => {
        const current = await api.get(prepared.id);
        if (current?.state !== 'rolling_back' || !current.reclaimData)
          throw new Error('Missing reclaim');
        if (change === 'revision') current.revision = (current.revision ?? 0) + 1;
        else current.reclaimData.outputData.keep[0]!.blindedMessage.B_ = 'changed';
        await repo.sendOperationRepository.update(current);
      };
    };
    await expect(api.reclaim(prepared.id)).rejects.toBeInstanceOf(SendOperationConflictError);
    expect(swaps).toHaveLength(0);
    expect((await api.get(prepared.id))?.reclaimData?.outputData.witnesses).toBeNull();
    expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(0);
    expect((await repo.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(1);
  },
);

it.each(['send', 'reclaim'] as const)(
  'refuses a late %s result for different persisted witnesses',
  async (kind) => {
    const { api, repo, swaps, mint } = await setup();
    const prepared = await api.prepare({ mintUrl, amount: 8, forceSwap: kind === 'send' });
    if (kind === 'reclaim') await api.execute(prepared);
    mint.state = 'PENDING';
    repo.onCommit = async (scope) => {
      const current = await scope.sendOperationRepository.getById(prepared.id);
      if (!current || current.state === 'init') throw new Error('Missing Send');
      const plan = kind === 'send' ? current.outputData : current.reclaimData?.outputData;
      if (!plan?.witnesses) return;
      repo.onCommit = undefined;
      plan.witnesses[0] = 'changed';
      repo.beforeNext = () => repo.sendOperationRepository.update(current);
    };
    const submission = kind === 'send' ? api.execute(prepared) : api.reclaim(prepared.id);
    await expect(submission).rejects.toBeInstanceOf(SendOperationConflictError);
    expect(swaps).toHaveLength(1);
    expect((await api.get(prepared.id))?.state).toBe(
      kind === 'send' ? 'executing' : 'rolling_back',
    );
    expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(0);
  },
);

it.each(['send', 'reclaim'] as const)(
  'allows one %s replay for two recovery workers observing the same revision',
  async (kind) => {
    const { api, repo, swaps, mint, request } = await setup();
    const prepared = await api.prepare({ mintUrl, amount: 8, forceSwap: kind === 'send' });
    mint.state = 'PENDING';
    mint.fail = true;
    if (kind === 'send') await expect(api.execute(prepared)).rejects.toThrow();
    else {
      await api.execute(prepared);
      await expect(api.reclaim(prepared.id)).rejects.toThrow();
    }
    expect(swaps).toHaveLength(1);
    mint.state = 'UNSPENT';
    mint.fail = false;
    await recoverTogether(repo, request);
    expect(swaps).toEqual([swaps[0]!, swaps[0]!]);
    expect((await api.get(prepared.id))?.state).toBe(kind === 'send' ? 'pending' : 'rolled_back');
    expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(
      kind === 'send' ? 0 : 1,
    );
  },
);
