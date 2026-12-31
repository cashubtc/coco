import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import {
  getDecodedToken,
  getEncodedToken,
  isBlsKeyset,
  sumProofs,
  type Proof,
  type Token,
} from '@cashu/cashu-ts';
import { expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider, type MintRequestFn } from '../../infra/MintRequestProvider.ts';
import type { SendSwapPlan } from '../../operations/send/SendOperation.ts';
import { StoredBalanceQueries } from '../../proofs/BalanceQueries.ts';
import type { Repositories } from '../../repositories';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { mapProofToCoreProof } from '../../utils.ts';
import { mintEight } from '../fixtures/MintEight.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';
import { rotate, seedV3Mint } from '../fixtures/V3Mint.ts';
import { v3ReceiveSession } from '../fixtures/V3Receive.ts';
import { v3SendSession } from '../fixtures/V3Swap.ts';

const mintUrl = process.env.MINT_URL!;
const mixed = process.env.MINT_PROFILE === 'mixed';
const total = mixed ? 16 : 8;
const split = mixed ? 11 : 5;
const change = total - split - 1;
const seed = () => crypto.getRandomValues(new Uint8Array(64));
const noSeed = async (): Promise<Uint8Array> => {
  throw new Error('seed offline');
};

async function balance(repo: Repositories, spendable: number, reserved = 0) {
  const snapshot = await new StoredBalanceQueries(
    repo.proofRepository,
    repo.mintRepository,
  ).getBalanceTotal();
  expect(snapshot.spendable.toNumber()).toBe(spendable);
  expect(snapshot.reserved.toNumber()).toBe(reserved);
  expect(snapshot.total.toNumber()).toBe(spendable + reserved);
}

// Only the transport is interrupted. Every delivered request goes to the pinned CDK mint.
function capture(send: MintRequestFn) {
  const swaps: string[] = [];
  const network = { interrupt: 'none' as 'none' | 'before' | 'after' | 'offline' };
  const request: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
    if (network.interrupt === 'offline') throw new Error('offline');
    const swap = options.endpoint.endsWith('/swap');
    if (swap) {
      const body = options.requestBody;
      swaps.push(typeof body === 'string' ? body : JSON.stringify(body));
      if (network.interrupt === 'before') {
        network.interrupt = 'offline';
        throw new Error('lost request');
      }
    }
    const result = await send<T>(options);
    if (swap && network.interrupt === 'after') {
      network.interrupt = 'offline';
      throw new Error('lost response');
    }
    return result;
  };
  return { request, swaps, network };
}

function checkWire(body: string, plan: SendSwapPlan, secrets: string[]) {
  const { inputs, outputs } = parseRequestBody(body)! as {
    inputs: Proof[];
    outputs: { B_: string; id: string; amount: number }[];
  };
  expect(inputs.map((proof) => proof.secret)).toEqual(secrets);
  const authorization = plan.authorization;
  if (!authorization || authorization === 'required')
    throw new Error('Missing committed witnesses');
  expect(inputs.map((p) => p.witness)).toEqual(authorization.inputs.map((p) => p.witness));
  expect(inputs.some((proof) => isBlsKeyset(proof.id))).toBe(true);
  for (const proof of inputs) {
    if (isBlsKeyset(proof.id)) expect(proof.witness).toBeTruthy();
    else expect(proof.witness).toBeUndefined();
  }
  expect(body).not.toMatch(
    /spend_info|spendInfo|secretKey|blindingFactor|dleq|usedByOperationId|stale/,
  );
  const planned = [...plan.keep, ...plan.send];
  for (const output of planned) {
    expect(body).not.toContain(output.spendInfo!.k!);
    expect(body).not.toContain(output.blindingFactor);
  }
  expect(outputs).toEqual(
    planned
      .map(({ blindedMessage: m }) => ({ ...m, amount: Number(m.amount) }))
      .sort((a, b) => a.amount - b.amount),
  );
}

async function fund(repo: Repositories) {
  const provider = new MintRequestProvider({ disabled: true });
  const adapter = new MintAdapter(provider);
  const legacy = mixed ? await mintEight(mintUrl, '01') : undefined;
  if (legacy) rotate('v3');
  const current = await mintEight(mintUrl, '02');
  const recipient = new MemoryRepositories();
  await recipient.init();
  for (const store of [repo, recipient]) {
    const { keysets } = await seedV3Mint(store, adapter, current.wallet);
    if (legacy) {
      const retired = keysets.find(({ id }) => id === legacy.proof.id)!;
      expect(retired.active).toBe(false);
      await store.keysetRepository.addKeyset(retired);
    }
  }
  const bearer = { ...current.proof, witness: 'stale' };
  const proofs = legacy ? [legacy.proof, bearer] : [bearer];
  await repo.proofRepository.saveProofs(
    mintUrl,
    mapProofToCoreProof(mintUrl, 'ready', proofs, { unit: 'sat' }),
  );
  const send = provider.getRequestFn(mintUrl);
  const receiverSeed = seed();
  const receiver = v3ReceiveSession(recipient, mintUrl, send, async () => receiverSeed);
  return {
    ...capture(send),
    bearer,
    async redeem(token: Token) {
      const encoded = getEncodedToken(token);
      expect(encoded).toStartWith('cashuB');
      const decoded = getDecodedToken(
        encoded,
        proofs.map(({ id }) => id),
      );
      expect(decoded.memo).toBe('for Carol');
      expect(decoded.proofs.map((p) => p.spend_info)).toEqual(
        token.proofs.map((p) => p.spend_info),
      );
      expect(decoded.proofs.every((p) => !p.witness)).toBe(true);
      await expect(receiver.api.prepare({ token: encoded })).rejects.toThrow(
        'BLS v3 keysets are not supported',
      );
      const prepared = await receiver.prepare(encoded);
      expect(prepared.fee.toNumber()).toBe(1);
      expect((await receiver.api.execute(prepared)).state).toBe('finalized');
      await balance(recipient, sumProofs(token.proofs).toNumber() - 1);
    },
  };
}

if (mixed || process.env.MINT_PROFILE === 'v3') {
  it('Coco v3 Send transfers exact proofs locally and cannot reclaim a recipient spend', async () => {
    const repo = new MemoryRepositories();
    await repo.init();
    try {
      const { request, swaps, bearer, redeem } = await fund(repo);
      const senderSeed = seed();
      const { api } = v3SendSession(repo, request, async () => senderSeed);
      const prepared = await api.prepare({ mintUrl, amount: total });
      expect(prepared.needsSwap).toBe(false);
      expect(prepared.fee.toNumber()).toBe(0);
      await balance(repo, 0, total);
      const { token } = await api.execute(prepared.id, { memo: ' for Carol ' });
      expect(swaps).toHaveLength(0);
      expect(token.proofs.find((p) => p.secret === bearer.secret)).toEqual({
        id: bearer.id,
        amount: bearer.amount,
        secret: bearer.secret,
        C: bearer.C,
        spend_info: bearer.spend_info,
      });
      expect(await repo.counterRepository.getCounter(mintUrl, bearer.id)).toBeNull();
      await balance(repo, 0);
      await redeem(token);
      await expect(api.reclaim(prepared.id)).rejects.toThrow();
      expect((await api.get(prepared.id))?.state).toBe('finalized');
      await api.recovery.run();
      expect(swaps).toHaveLength(1);
      await balance(repo, 0);
    } finally {
      if (mixed) rotate('v2');
    }
  }, 60_000);

  it('Coco v3 Send covers the recipient fee and keeps only change after redemption', async () => {
    const repo = new MemoryRepositories();
    await repo.init();
    try {
      const { request, swaps, redeem } = await fund(repo);
      const senderSeed = seed();
      const { api } = v3SendSession(repo, request, async () => senderSeed);
      const prepared = await api.prepare({ mintUrl, amount: split - 1, coverReceiverFees: true });
      expect(prepared.amount.toNumber()).toBe(split);
      expect(prepared.fee.toNumber()).toBe(1);
      const { token, operation } = await api.execute(prepared, { memo: 'for Carol' });
      expect(swaps).toHaveLength(1);
      checkWire(swaps[0]!, operation.outputData!, prepared.inputProofSecrets);
      expect(sumProofs(token.proofs).toNumber()).toBe(split);
      await balance(repo, change);
      await redeem(token);
      await expect(api.reclaim(prepared.id)).rejects.toThrow();
      expect((await api.get(prepared.id))?.state).toBe('finalized');
      await balance(repo, change);
    } finally {
      if (mixed) rotate('v2');
    }
  }, 60_000);

  it('Coco v3 Send replays the same unspent direct reclaim once after a lost request', async () => {
    const repo = new MemoryRepositories();
    await repo.init();
    try {
      const { request, swaps, network, bearer } = await fund(repo);
      const senderSeed = seed();
      const { api } = v3SendSession(repo, request, async () => senderSeed);
      const prepared = await api.prepare({ mintUrl, amount: total });
      await api.execute(prepared.id);
      network.interrupt = 'before';
      await expect(api.reclaim(prepared.id)).rejects.toThrow('lost request');
      const saved = await api.get(prepared.id);
      expect(saved?.state).toBe('rolling_back');
      const plan = saved!.reclaimData!;
      checkWire(swaps[0]!, plan.outputData, plan.inputProofSecrets);
      expect(swaps[0]).not.toContain(bearer.spend_info!.k!);
      await balance(repo, 0);
      const counter = await repo.counterRepository.getCounter(mintUrl, bearer.id);
      network.interrupt = 'none';
      const restart = v3SendSession(repo, request, noSeed).api;
      await restart.recovery.run();
      await restart.recovery.run();
      expect(swaps).toEqual([swaps[0]!, swaps[0]!]);
      expect((await restart.get(prepared.id))?.state).toBe('rolled_back');
      expect(await repo.counterRepository.getCounter(mintUrl, bearer.id)).toEqual(counter);
      await balance(repo, total - 1);
    } finally {
      if (mixed) rotate('v2');
    }
  }, 60_000);

  it.each(['before', 'after'] as const)(
    'Coco v3 Send reopens SQLite %s CDK split submission',
    async (interruption) => {
      const dir = mkdtempSync(join(tmpdir(), 'send-v3-'));
      const path = join(dir, 'wallet.sqlite');
      let database: Database | undefined;
      async function open() {
        database?.close();
        database = new Database(path);
        const repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
        await repo.init();
        return repo;
      }
      try {
        let repo = await open();
        const { request, swaps, network, bearer, redeem } = await fund(repo);
        const senderSeed = seed();
        const { api } = v3SendSession(repo, request, async () => senderSeed);
        const prepared = await api.prepare({ mintUrl, amount: split });
        expect(prepared.needsSwap).toBe(true);
        expect(prepared.inputAmount.toNumber()).toBe(total);
        expect(prepared.fee.toNumber()).toBe(1);
        const counter = await repo.counterRepository.getCounter(mintUrl, bearer.id);
        repo = await open();
        network.interrupt = interruption;
        const submit = v3SendSession(repo, request, noSeed).api;
        await expect(submit.execute(prepared.id, { memo: ' for Carol ' })).rejects.toThrow('lost');
        const saved = await submit.get(prepared.id);
        if (saved?.state !== 'executing') throw new Error('Expected executing Send');
        checkWire(swaps[0]!, saved.outputData!, prepared.inputProofSecrets);
        expect(swaps[0]).not.toContain(bearer.spend_info!.k!);
        await balance(repo, 0, total);
        repo = await open();
        network.interrupt = 'none';
        const restart = v3SendSession(repo, request, async () => senderSeed).api;
        await restart.recovery.run();
        await restart.recovery.run();
        const pending = await restart.get(prepared.id);
        if (pending?.state !== 'pending' || !pending.token)
          throw new Error('Expected recovered token');
        expect(swaps).toHaveLength(interruption === 'before' ? 2 : 1);
        if (interruption === 'before') expect(swaps[1]).toBe(swaps[0]);
        const { token } = pending;
        expect(sumProofs(token.proofs).toNumber()).toBe(split);
        expect(token.proofs.map((p) => p.spend_info)).toEqual(
          prepared.outputData!.send.map((o) => o.spendInfo),
        );
        expect(JSON.stringify(token)).not.toMatch(/witness|blindingFactor|createdByOperationId/);
        expect(JSON.stringify(token)).not.toContain(bearer.spend_info!.k!);
        for (const output of prepared.outputData!.keep) {
          expect(JSON.stringify(token)).not.toContain(output.spendInfo!.k!);
          expect(JSON.stringify(token)).not.toContain(output.blindingFactor);
        }
        expect(await repo.counterRepository.getCounter(mintUrl, bearer.id)).toEqual(counter);
        await balance(repo, change);

        if (interruption === 'after') {
          await redeem(token);
          expect((await restart.refresh(prepared.id)).state).toBe('finalized');
          await balance(repo, change);
          return;
        }

        network.interrupt = 'after';
        await expect(restart.reclaim(prepared.id)).rejects.toThrow('lost response');
        const reclaim = (await restart.get(prepared.id))!.reclaimData!;
        checkWire(swaps[2]!, reclaim.outputData, reclaim.inputProofSecrets);
        for (const proof of token.proofs) expect(swaps[2]).not.toContain(proof.spend_info!.k!);
        const next = await repo.counterRepository.getCounter(mintUrl, bearer.id);
        expect(next!.counter).toBe(counter!.counter + reclaim.outputData.keep.length);
        await balance(repo, change);
        repo = await open();
        network.interrupt = 'none';
        const recovered = v3SendSession(repo, request, noSeed).api;
        await recovered.recovery.run();
        await recovered.recovery.run();
        expect((await recovered.get(prepared.id))?.state).toBe('rolled_back');
        expect(swaps).toHaveLength(3);
        await balance(repo, total - 2);
        expect(await repo.counterRepository.getCounter(mintUrl, bearer.id)).toEqual(next);
      } finally {
        database?.close();
        rmSync(dir, { recursive: true, force: true });
        if (mixed) rotate('v2');
      }
    },
    60_000,
  );
}
