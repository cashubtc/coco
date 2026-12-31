import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { getEncodedToken, sumProofs, type Proof, type Wallet } from '@cashu/cashu-ts';
import { expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider, type MintRequestFn } from '../../infra/MintRequestProvider.ts';
import { fromMintKeyset } from '../../proofs/KeysetValidation.ts';
import type { Repositories } from '../../repositories';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { mintEight } from '../fixtures/MintEight.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';
import { v3ReceiveSession, v3SendSession } from '../fixtures/V3Swap.ts';

const profile = process.env.MINT_PROFILE;
const mintUrl = process.env.MINT_URL!;

function rotate(version: 'v2' | 'v3') {
  execFileSync(process.env.MINT_ROTATE_CMD!, [version], {
    env: { ...process.env, CUSTOM_UNIT: 'sat' },
  });
}

async function seedV3Mint(repo: Repositories, adapter: MintAdapter, wallet: Wallet) {
  const { mintInfo, keysets } = await adapter.fetchMintMetadata(mintUrl, []);
  await repo.mintRepository.addNewMint({
    mintUrl,
    name: 'CDK',
    trusted: true,
    mintInfo,
    createdAt: 1,
    updatedAt: Math.floor(Date.now() / 1000),
  });
  const keyset = wallet.getKeyset();
  const active = fromMintKeyset(mintUrl, keyset.toMintKeyset(), keyset.keys);
  await repo.keysetRepository.addKeyset(active);
  return { active, keysets };
}

function loseSwapResponse(send: MintRequestFn) {
  const swaps: Record<string, unknown>[] = [];
  let offline = false;
  const request: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
    if (offline) throw new Error('offline');
    const result = await send<T>(options);
    if (options.endpoint.endsWith('/swap')) {
      swaps.push(parseRequestBody(options.requestBody)!);
      offline = true;
      throw new Error('lost Swap response');
    }
    return result;
  };
  return {
    request,
    swaps,
    reconnect() {
      offline = false;
    },
  };
}

if (profile === 'v3') {
  it('Coco v3 Send reclaim spends only the token outputs of a completed CDK Swap', async () => {
    const repo = new MemoryRepositories();
    await repo.init();
    const provider = new MintRequestProvider({ disabled: true });
    const { wallet, proof } = await mintEight(mintUrl, '02');
    await seedV3Mint(repo, new MintAdapter(provider), wallet);
    await repo.proofRepository.saveProofs(mintUrl, [
      { ...proof, mintUrl, unit: 'sat', state: 'ready' },
    ]);
    const seed = crypto.getRandomValues(new Uint8Array(64));
    const { api } = v3SendSession(repo, provider.getRequestFn(mintUrl), async () => seed);
    const prepared = await api.prepare({ mintUrl, amount: 6 });
    expect(prepared.needsSwap).toBe(true);
    const { token } = await api.execute(prepared);
    await api.reclaim(prepared.id);

    const result = await api.get(prepared.id);
    if (result?.state !== 'rolled_back') throw new Error('Expected a reclaimed Send');
    expect(result.outputData).toEqual(prepared.outputData);
    const secrets = token.proofs.map((p) => p.secret).sort();
    expect(result.reclaimData?.inputProofSecrets.slice().sort()).toEqual(secrets);
    expect(Object.keys(result.reclaimData!.inputWitnesses!).sort()).toEqual(secrets);
    // The original change and the reclaim together leave 8 sat minus two Swap fees.
    expect(sumProofs(await repo.proofRepository.getAvailableProofs(mintUrl)).toNumber()).toBe(6);
  }, 60_000);
}

if (profile === 'mixed' || profile === 'v3') {
  it('Coco v3 Send reclaim restores a lost CDK Swap and leaves one spendable result', async () => {
    const repo = new MemoryRepositories();
    await repo.init();
    const provider = new MintRequestProvider({ disabled: true });
    const adapter = new MintAdapter(provider);
    const legacy = profile === 'mixed' ? await mintEight(mintUrl, '01') : undefined;
    try {
      if (legacy) rotate('v3');
      const current = await mintEight(mintUrl, '02');
      const { keysets } = await seedV3Mint(repo, adapter, current.wallet);
      if (legacy)
        await repo.keysetRepository.addKeyset(keysets.find((k) => k.id === legacy.proof.id)!);
      const inputs = legacy ? [legacy.proof, current.proof] : [current.proof];
      await repo.proofRepository.saveProofs(
        mintUrl,
        inputs.map((proof) => ({
          ...proof,
          mintUrl,
          unit: 'sat',
          state: 'ready' as const,
        })),
      );

      const { request, swaps, reconnect } = loseSwapResponse(provider.getRequestFn(mintUrl));
      const seed = crypto.getRandomValues(new Uint8Array(64));
      const { api } = v3SendSession(repo, request, async () => seed);
      const amount = sumProofs(inputs);
      const prepared = await api.prepare({ mintUrl, amount });
      expect(prepared.needsSwap).toBe(false);
      await api.execute(prepared);
      await expect(api.reclaim(prepared.id)).rejects.toThrow('lost Swap response');
      const interrupted = await api.get(prepared.id);
      expect(interrupted?.state).toBe('rolling_back');
      const plan = interrupted!.reclaimData!;
      const wire = swaps[0]!.inputs as Proof[];
      expect(wire.map((p) => p.secret)).toEqual(plan.inputProofSecrets);
      expect(Object.keys(plan.inputWitnesses!)).toEqual([current.proof.secret]);
      for (const proof of wire) expect(proof.witness).toBe(plan.inputWitnesses![proof.secret]);
      expect((swaps[0]!.outputs as { B_: string }[]).map((o) => o.B_)).toEqual(
        plan.outputData.keep.map((o) => o.blindedMessage.B_),
      );
      expect(JSON.stringify(swaps)).not.toMatch(/spend_info|spendInfo|secretKey|dleq/);

      reconnect();
      const restart = v3SendSession(repo, request, async () => {
        throw new Error('seed offline');
      });
      await restart.api.recovery.run();
      expect((await restart.api.get(prepared.id))?.state).toBe('rolled_back');
      expect(swaps).toHaveLength(1);
      expect(await repo.historyRepository.getPaginatedHistoryEntries(10, 0)).toMatchObject([
        { type: 'send', operationId: prepared.id, state: 'rolled_back' },
      ]);
      const available = await repo.proofRepository.getAvailableProofs(mintUrl);
      expect(sumProofs(available).toNumber()).toBe(amount.toNumber() - 1);
      const spent = await current.wallet.completeSwap(
        await current.wallet.prepareSwapToReceive(available),
      );
      expect(sumProofs(spent.keep).toNumber()).toBe(amount.toNumber() - 2);
    } finally {
      if (legacy) rotate('v2');
    }
  }, 60_000);

  it('Coco v3 Receive recovers a lost CDK Swap response without a second spend', async () => {
    const repo = new MemoryRepositories();
    await repo.init();
    const provider = new MintRequestProvider({ disabled: true });
    const adapter = new MintAdapter(provider);
    const legacy = profile === 'mixed' ? await mintEight(mintUrl, '01') : undefined;
    try {
      if (legacy) rotate('v3');
      const current = await mintEight(mintUrl, '02');
      const { keysets } = await seedV3Mint(repo, adapter, current.wallet);
      const inputs = legacy ? [legacy.proof, current.proof] : [current.proof];
      if (legacy) {
        const retired = keysets.find(({ id }) => id === legacy.proof.id)!;
        expect(retired.active).toBe(false);
        await repo.keysetRepository.addKeyset(retired);
      }
      const { request, swaps, reconnect } = loseSwapResponse(provider.getRequestFn(mintUrl));
      const session = v3ReceiveSession(repo, mintUrl, request, async () =>
        crypto.getRandomValues(new Uint8Array(64)),
      );
      const token = { mint: mintUrl, unit: 'sat', proofs: inputs };
      await expect(session.api.prepare({ token })).rejects.toThrow(
        'BLS v3 keysets are not supported',
      );
      const prepared = await session.prepare(getEncodedToken(token));
      expect(prepared.fee.toNumber()).toBe(1);
      await expect(session.api.execute(prepared)).rejects.toThrow('lost Swap response');
      const saved = await repo.receiveOperationRepository.getById(prepared.id);
      expect(saved?.state).toBe('executing');
      const wire = swaps[0]!.inputs as Proof[];
      expect(wire.map((p) => p.secret)).toEqual(inputs.map((p) => p.secret));
      expect(wire.at(-1)?.witness).toBeTruthy();
      expect(wire.at(-1)?.witness).toBe(saved?.inputProofs.at(-1)?.witness);
      expect(JSON.stringify(swaps)).not.toMatch(/spend_info|spendInfo|secretKey|dleq/);
      expect((swaps[0]!.outputs as { B_: string }[]).map((o) => o.B_)).toEqual(
        prepared.outputData.keep.map((o) => o.blindedMessage.B_),
      );
      reconnect();
      const restart = v3ReceiveSession(repo, mintUrl, request, async () => {
        throw new Error('seed offline');
      });
      await restart.api.recovery.run();
      expect((await restart.api.refresh(prepared.id)).state).toBe('finalized');
      expect(swaps).toHaveLength(1);
      const received = await repo.proofRepository.getAvailableProofs(mintUrl);
      expect(sumProofs(received).toNumber()).toBe(legacy ? 15 : 7);
      expect(received.every((p) => p.spend_info?.k && p.id === current.proof.id)).toBe(true);
    } finally {
      if (legacy) rotate('v2');
    }
  }, 60_000);
}

if (profile === 'mixed') {
  it('Coco v3 Receive can redeem rolled-back inputs after CDK rejects retired outputs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'receive-rotation-'));
    const path = join(dir, 'wallet.sqlite');
    let database: Database | undefined;
    const provider = new MintRequestProvider({ disabled: true });
    const adapter = new MintAdapter(provider);
    const request = provider.getRequestFn(mintUrl);
    const seed = crypto.getRandomValues(new Uint8Array(64));
    async function openSession() {
      database?.close();
      database = new Database(path);
      const repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
      await repo.init();
      return { repo, ...v3ReceiveSession(repo, mintUrl, request, async () => seed) };
    }

    let rotatedBack = false;
    try {
      rotate('v3');
      const { wallet, proof } = await mintEight(mintUrl, '02');
      const session = await openSession();
      const { active } = await seedV3Mint(session.repo, adapter, wallet);
      const prepared = await session.prepare({ mint: mintUrl, unit: 'sat', proofs: [proof] });
      const counter = await session.repo.counterRepository.getCounter(mintUrl, active.id);
      expect(counter).not.toBeNull();

      // Rotate behind the Wallet's fresh snapshot so only the mint knows the outputs retired.
      const restart = await openSession();
      rotate('v2');
      rotatedBack = true;
      await expect(restart.api.execute(prepared.id)).rejects.toMatchObject({ code: 12002 });
      expect(await wallet.checkProofsStates([proof])).toMatchObject([{ state: 'UNSPENT' }]);

      const retry = await openSession();
      const { repo } = retry;
      const failed = await retry.api.get(prepared.id);
      if (failed?.state !== 'rolled_back') throw new Error('Expected a definitive rollback');
      expect(await repo.proofRepository.getAvailableProofs(mintUrl)).toHaveLength(0);
      expect(await repo.counterRepository.getCounter(mintUrl, active.id)).toEqual(counter);
      expect(failed.inputProofs[0]?.spend_info).toEqual(proof.spend_info);
      expect(failed.inputProofs[0]?.witness).toBeUndefined();

      const { keysets } = await adapter.fetchMintMetadata(mintUrl, []);
      await repo.keysetRepository.addKeyset({ ...active, active: false });
      await repo.keysetRepository.addKeyset(keysets.find((k) => k.active && k.unit === 'sat')!);
      const fresh = await retry.prepare(
        { mint: failed.mintUrl, unit: failed.unit, proofs: failed.inputProofs },
        'replacement',
      );
      expect((await retry.api.execute(fresh.id)).state).toBe('finalized');
      expect(sumProofs(await repo.proofRepository.getAvailableProofs(mintUrl)).toNumber()).toBe(7);
      expect(await repo.counterRepository.getCounter(mintUrl, active.id)).toEqual(counter);
    } finally {
      database?.close();
      rmSync(dir, { recursive: true, force: true });
      if (!rotatedBack) rotate('v2');
    }
  }, 60_000);
}
