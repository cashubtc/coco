import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import {
  Wallet,
  getDecodedToken,
  getEncodedToken,
  isBlsKeyset,
  sumProofs,
  type Token,
} from '@cashu/cashu-ts';
import { expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider, type MintRequestFn } from '../../infra/MintRequestProvider.ts';
import type { SendSwapPlan } from '../../operations/send/SendOperation.ts';
import { StoredBalanceQueries } from '../../proofs/BalanceQueries.ts';
import { fromMintKeyset } from '../../proofs/KeysetValidation.ts';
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
    inputs: { id: string; secret: string; witness?: string }[];
    outputs: { B_: string; id: string; amount: number }[];
  };
  expect(inputs.map((proof) => proof.secret)).toEqual(secrets);
  expect(plan.witnesses).toEqual(inputs.map((proof) => proof.witness ?? null));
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
    if (isBlsKeyset(output.blindedMessage.id)) expect(body).not.toContain(output.spendInfo!.k!);
    expect(body).not.toContain(output.blindingFactor);
  }
  expect(outputs).toEqual(
    planned
      .map(({ blindedMessage: m }) => ({ ...m, amount: Number(m.amount) }))
      .sort((a, b) => a.amount - b.amount),
  );
}

async function fund(repo: Repositories, inputs: 'mixed' | 'v3' = mixed ? 'mixed' : 'v3') {
  const provider = new MintRequestProvider({ disabled: true });
  const adapter = new MintAdapter(provider);
  const legacy = inputs === 'mixed' ? await mintEight(mintUrl, '01') : undefined;
  if (mixed) rotate('v3');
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
    current,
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

function sqliteWallet() {
  const dir = mkdtempSync(join(tmpdir(), 'send-v3-'));
  const path = join(dir, 'wallet.sqlite');
  const bytes = seed();
  let db: Database | undefined;
  return {
    get db() {
      if (!db) throw new Error('Database is closed');
      return db;
    },
    async load() {
      return bytes;
    },
    async reopen() {
      db?.close();
      db = new Database(path);
      const repo = new SqlStorageRepositories({ database: new SqliteDb({ database: db }) });
      await repo.init();
      return repo;
    },
    close() {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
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

  it('Coco v3 Send keeps a one-sat reclaim retryable if its fee-only completion fails', async () => {
    const sender = sqliteWallet();
    try {
      let repo = await sender.reopen();
      const { request, swaps, bearer } = await fund(repo, 'v3');
      const { api, eventBus } = v3SendSession(repo, request, sender.load);
      const prepared = await api.prepare({ mintUrl, amount: 1 });
      const { token } = await api.execute(prepared);
      const counter = await repo.counterRepository.getCounter(mintUrl, bearer.id);
      const rolledBack: string[] = [];
      const onRollback = ({ operationId }: { operationId: string }) => {
        rolledBack.push(operationId);
      };
      eventBus.on('send:rolled-back', onRollback);
      sender.db.exec(`
        CREATE TEMP TRIGGER stop_completion BEFORE UPDATE ON coco_cashu_send_operations
        WHEN NEW.state = 'rolled_back' BEGIN SELECT RAISE(ABORT, 'interrupt completion'); END;
      `);
      await expect(api.reclaim(prepared.id)).rejects.toThrow('interrupt completion');
      expect(rolledBack).toEqual([]);

      repo = await sender.reopen();
      const restart = v3SendSession(repo, request, sender.load);
      restart.eventBus.on('send:rolled-back', onRollback);
      await restart.api.recovery.run();
      await restart.api.recovery.run();
      expect((await restart.api.get(prepared.id))?.state).toBe('pending');
      await restart.api.reclaim(prepared.id);
      expect((await restart.api.get(prepared.id))?.state).toBe('rolled_back');
      expect(rolledBack).toEqual([prepared.id]);
      expect(swaps).toHaveLength(1); // Only the original split.
      expect(await repo.counterRepository.getCounter(mintUrl, bearer.id)).toEqual(counter);
      expect(
        await repo.proofRepository.getProofBySecret(mintUrl, token.proofs[0]!.secret),
      ).toMatchObject({
        state: 'inflight',
        createdByOperationId: prepared.id,
      });
      await balance(repo, 6);
    } finally {
      sender.close();
      if (mixed) rotate('v2');
    }
  }, 60_000);

  it.each(['before', 'after'] as const)(
    'Coco v3 Send reopens SQLite %s CDK split submission',
    async (interruption) => {
      const sender = sqliteWallet();
      try {
        let repo = await sender.reopen();
        const { request, swaps, network, bearer, redeem } = await fund(repo);
        const { api } = v3SendSession(repo, request, sender.load);
        const prepared = await api.prepare({ mintUrl, amount: split });
        expect(prepared.needsSwap).toBe(true);
        expect(prepared.outputData?.witnesses).toBeUndefined();
        expect(prepared.inputAmount.toNumber()).toBe(total);
        expect(prepared.fee.toNumber()).toBe(1);
        const counter = await repo.counterRepository.getCounter(mintUrl, bearer.id);
        repo = await sender.reopen();
        network.interrupt = interruption;
        const submit = v3SendSession(repo, request, noSeed).api;
        await expect(submit.execute(prepared.id, { memo: ' for Carol ' })).rejects.toThrow('lost');
        const saved = await submit.get(prepared.id);
        if (saved?.state !== 'executing') throw new Error('Expected executing Send');
        checkWire(swaps[0]!, saved.outputData!, prepared.inputProofSecrets);
        expect(swaps[0]).not.toContain(bearer.spend_info!.k!);
        await balance(repo, 0, total);
        repo = await sender.reopen();
        network.interrupt = 'none';
        const restart = v3SendSession(repo, request, sender.load).api;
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
        repo = await sender.reopen();
        network.interrupt = 'none';
        const recovered = v3SendSession(repo, request, noSeed).api;
        await recovered.recovery.run();
        await recovered.recovery.run();
        expect((await recovered.get(prepared.id))?.state).toBe('rolled_back');
        expect(swaps).toHaveLength(3);
        await balance(repo, total - 2);
        expect(await repo.counterRepository.getCounter(mintUrl, bearer.id)).toEqual(next);
      } finally {
        sender.close();
        if (mixed) rotate('v2');
      }
    },
    60_000,
  );
}

if (mixed) {
  async function rotateOutputs(repo: Repositories, previousId: string, version: 'v2' | 'v3') {
    const previous = (await repo.keysetRepository.getKeysetById(mintUrl, previousId))!;
    rotate(version);
    const fresh = new Wallet(mintUrl, { unit: 'sat' });
    await fresh.loadMint();
    const next = fresh.getKeyset();
    const active = fromMintKeyset(mintUrl, next.toMintKeyset(), next.keys);
    expect(active.id).toStartWith(version === 'v2' ? '01' : '02');
    expect(active.id).not.toBe(previousId);
    await repo.keysetRepository.addKeyset({ ...previous, active: false });
    await repo.keysetRepository.addKeyset(active);
    return active.id;
  }

  it('does not replace a missing reclaim plan after a v3 split into legacy proofs', async () => {
    const sender = sqliteWallet();
    try {
      let repo = await sender.reopen();
      const { current, swaps, request, network } = await fund(repo, 'v3');
      const legacy = await rotateOutputs(repo, current.proof.id, 'v2');
      const { api } = v3SendSession(repo, request, sender.load);
      const prepared = await api.prepare({ mintUrl, amount: 5 });
      const { token, operation } = await api.execute(prepared);
      checkWire(swaps[0]!, operation.outputData!, prepared.inputProofSecrets);
      expect(token.proofs.every((proof) => proof.id === legacy)).toBe(true);

      const active = await rotateOutputs(repo, legacy, 'v3');
      network.interrupt = 'before';
      await expect(api.reclaim(prepared.id)).rejects.toThrow('lost request');
      const saved = await api.get(prepared.id);
      if (saved?.state !== 'rolling_back' || !saved.reclaimData)
        throw new Error('Expected an interrupted reclaim');
      expect(saved.revision).toBe(3);
      const counter = await repo.counterRepository.getCounter(mintUrl, active);
      expect(counter?.counter).toBe(1);
      await repo.sendOperationRepository.update({ ...saved, reclaimData: undefined });

      repo = await sender.reopen();
      network.interrupt = 'none';
      const restart = v3SendSession(repo, request, sender.load).api;
      await restart.recovery.run();
      await restart.recovery.run();
      expect(swaps).toHaveLength(2); // Original split and interrupted reclaim only.
      expect(await repo.counterRepository.getCounter(mintUrl, active)).toEqual(counter);
      expect(await restart.get(prepared.id)).toEqual({ ...saved, reclaimData: undefined });
      await balance(repo, 2);
    } finally {
      sender.close();
      rotate('v2');
    }
  }, 60_000);

  it.each(['same', 'v2', 'v3'] as const)(
    'recovers a never-submitted reclaim after restart (keyset = %s)',
    async (rotation) => {
      const sender = sqliteWallet();
      try {
        let repo = await sender.reopen();
        const { current, swaps, request } = await fund(repo, 'v3');
        const originalId = current.proof.id;
        const { api } = v3SendSession(repo, request, sender.load);
        const prepared = await api.prepare({ mintUrl, amount: 8 });
        expect(prepared.needsSwap).toBe(false);
        await api.execute(prepared);
        sender.db.exec(
          "CREATE TRIGGER stop_claim BEFORE UPDATE ON coco_cashu_send_operations WHEN OLD.state = 'rolling_back' AND NEW.state = 'rolling_back' BEGIN SELECT RAISE(ABORT,'interrupt signing'); END;",
        );
        await expect(api.reclaim(prepared.id)).rejects.toThrow('interrupt signing');
        const unsigned = await api.get(prepared.id);
        expect(unsigned?.state).toBe('rolling_back');
        expect(unsigned?.reclaimData?.outputData.witnesses).toBeNull();
        expect(swaps).toHaveLength(0);
        const counter = await repo.counterRepository.getCounter(mintUrl, originalId);
        sender.db.exec('DROP TRIGGER stop_claim');
        repo = await sender.reopen();
        const expectedKeyset =
          rotation === 'same' ? originalId : await rotateOutputs(repo, originalId, rotation);
        const before = (await current.wallet.checkProofsStates([current.proof]))[0]!.state;
        expect(before).toBe('UNSPENT');
        const restart = v3SendSession(
          repo,
          request,
          rotation === 'same' ? noSeed : sender.load,
        ).api;
        await restart.recovery.run();
        await restart.recovery.run();
        const saved = await restart.get(prepared.id);
        const after = (await current.wallet.checkProofsStates([current.proof]))[0]!.state;
        expect(await repo.counterRepository.getCounter(mintUrl, originalId)).toEqual(counter);
        expect(saved?.state).toBe('rolled_back');
        expect(swaps).toHaveLength(1);
        const plan = saved!.reclaimData!;
        checkWire(swaps[0]!, plan.outputData, plan.inputProofSecrets);
        expect(plan.outputData.keep.every((o) => o.blindedMessage.id === expectedKeyset)).toBe(
          true,
        );
        expect((await repo.counterRepository.getCounter(mintUrl, expectedKeyset))?.counter).toBe(
          plan.outputData.keep.length,
        );
        if (rotation === 'same')
          expect(plan.outputData.keep).toEqual(unsigned!.reclaimData!.outputData.keep);
        expect(after).toBe('SPENT');
        await balance(repo, 7);
      } finally {
        sender.close();
        rotate('v2');
      }
    },
    60_000,
  );

  it.each(['normal', 'missing witness', 'truncated outputs'])(
    'recovers a spent split Send only when its outputs cover the full amount (%s)',
    async (mode) => {
      const sender = sqliteWallet();
      try {
        let repo = await sender.reopen();
        const { current, swaps, request, network } = await fund(repo, 'v3');
        const { api } = v3SendSession(repo, request, sender.load);
        const prepared = await api.prepare({ mintUrl, amount: 5 });
        expect(prepared.needsSwap).toBe(true);
        expect(prepared.fee.toNumber()).toBe(1);
        network.interrupt = 'after';
        await expect(api.execute(prepared)).rejects.toThrow('lost response');
        const saved = await api.get(prepared.id);
        if (saved?.state !== 'executing' || !saved.outputData)
          throw new Error('Expected an executing Send');
        checkWire(swaps[0]!, saved.outputData, prepared.inputProofSecrets);
        expect((await current.wallet.checkProofsStates([current.proof]))[0]!.state).toBe('SPENT');
        network.interrupt = 'none';
        await balance(repo, 0, 8);
        if (mode !== 'normal') {
          // A field-selecting adapter may omit witnesses or part of the output plan.
          const outputData = { ...saved.outputData, witnesses: undefined };
          if (mode === 'truncated outputs') {
            outputData.send = outputData.send.filter((o) => Number(o.blindedMessage.amount) === 4);
            expect(outputData.send).toHaveLength(1);
          }
          await repo.sendOperationRepository.update({ ...saved, outputData });
        }
        repo = await sender.reopen();
        const { api: restart, eventBus } = v3SendSession(repo, request, noSeed);
        const pending: string[] = [];
        eventBus.on('send:pending', ({ operationId }) => {
          pending.push(operationId);
        });
        await restart.recovery.run();
        await restart.recovery.run();
        const recovered = await restart.get(prepared.id);
        expect(swaps).toHaveLength(1);
        if (mode === 'truncated outputs') {
          expect(pending).toEqual([]);
          expect(recovered?.state).toBe('executing');
          await balance(repo, 0, 8);
          return;
        }
        expect(pending).toEqual([prepared.id]);
        if (recovered?.state !== 'pending' || !recovered.token)
          throw new Error('Expected a pending Send with a recovered token');
        expect(sumProofs(recovered.token.proofs).toNumber()).toBe(5);
        expect(recovered.token.proofs.map((p) => p.spend_info)).toEqual(
          prepared.outputData!.send.map((o) => o.spendInfo),
        );
        await balance(repo, 2);
      } finally {
        sender.close();
        rotate('v2');
      }
    },
    60_000,
  );
}
