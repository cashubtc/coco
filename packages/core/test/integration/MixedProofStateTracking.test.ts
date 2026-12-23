import { execFileSync } from 'node:child_process';
import { Database } from 'bun:sqlite';
import { Amount, OutputData, Wallet, hashToCurveHex, sumProofs, type Proof } from '@cashu/cashu-ts';
import { expect, it, spyOn } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { initializeCoco, type Manager } from '../../Manager.ts';
import { CashuReceiveRemote } from '../../infra/handlers/receive/CashuReceiveRemote.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import type { WsRequest } from '../../infra/SubscriptionProtocol.ts';
import { StoredMintQueries } from '../../mints/MintMetadata.ts';
import { fromMintKeyset } from '../../proofs/KeysetValidation.ts';
import type { Repositories } from '../../repositories/index.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { MintService } from '../../services/MintService.ts';
import { SeedService } from '../../services/SeedService.ts';
import { WalletService } from '../../services/WalletService.ts';
import { decodeTokenWithKeysets } from '../../tokens/TokenDecoding.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import { serializeOutputData } from '../../utils.ts';
import { pendingSend } from '../fixtures/SendOperation.ts';
import { waitFor } from '../waitFor.ts';

const mintUrl = process.env.MINT_URL!;
const unit = 'sat';

async function mintEight(version: '01' | '02') {
  const wallet = new Wallet(mintUrl, { unit });
  await wallet.loadMint();
  expect(wallet.getKeyset().id).toStartWith(version);
  expect(wallet.getKeyset().toMintKeyset().input_fee_ppk).toBe(100);
  const { pubkey, privkey } = await wallet.createQuoteLockKey({ random: true });
  let quote = await wallet.createMintQuoteBolt11(8, pubkey);
  for (let i = 0; i < 75 && quote.state !== 'PAID'; i++) {
    await Bun.sleep(200);
    quote = await wallet.checkMintQuoteBolt11(quote);
  }
  expect(quote.state).toBe('PAID');
  const proofs = await wallet.mintProofsBolt11(
    8,
    quote,
    { privkey },
    {
      type: 'random',
      denominations: [8],
    },
  );
  expect(proofs).toHaveLength(1);
  expect(proofs[0]!.id).toBe(wallet.getKeyset().id);
  return { wallet, proof: proofs[0]! };
}

async function observeSend(repo: Repositories, seed: Uint8Array, wallet: Wallet, inputs: Proof[]) {
  const id = 'mixed-send';
  const proofs = inputs.map((proof) => ({
    ...proof,
    mintUrl,
    unit,
    usedByOperationId: id,
    state: 'inflight' as const,
  }));
  await repo.proofRepository.saveProofs(mintUrl, proofs);
  await repo.sendOperationRepository.create(pendingSend(id, proofs));
  const ys = inputs.map(({ secret, id }) => hashToCurveHex(secret, id));
  expect(ys.map((y) => y.length)).toEqual([66, 96]);
  const frames: WsRequest[] = [];
  const spent = new Set<string>();
  let acknowledged: string | undefined;
  let socketUrl: string | undefined;
  // Block both the startup recovery check and the hybrid transport's initial poll.
  const originalFetch = globalThis.fetch;
  const blocked: string[] = [];
  const transport = spyOn(globalThis, 'fetch').mockImplementation((async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === mintUrl + '/v1/checkstate') {
      blocked.push(url);
      throw new Error('HTTP proof observation disabled');
    }
    return originalFetch(input, init);
  }) as typeof fetch);
  let coco: Manager | undefined;
  try {
    coco = await initializeCoco({
      repo,
      seedGetter: async () => seed,
      requestRateLimit: { disabled: true },
      watchers: {
        mintOperationWatcher: { disabled: true },
        meltQuoteWatcher: { disabled: true },
        proofStateWatcher: { watchExistingInflightOnStart: true },
      },
      processors: {
        mintOperationProcessor: { disabled: true },
        meltSettlementProcessor: { disabled: true },
        mintSwapOperationProcessor: { disabled: true },
      },
      webSocketFactory(url) {
        socketUrl = url;
        const socket = new WebSocket(url);
        socket.addEventListener('message', ({ data }) => {
          const message = JSON.parse(String(data));
          if (message.result?.status === 'OK') acknowledged = message.result.subId;
          const payload = message.params?.payload;
          if (payload?.state === 'SPENT') spent.add(payload.Y);
        });
        return {
          addEventListener: socket.addEventListener.bind(socket),
          removeEventListener: socket.removeEventListener.bind(socket),
          close: socket.close.bind(socket),
          send(data) {
            frames.push(JSON.parse(data));
            socket.send(data);
          },
        };
      },
    });
    await waitFor(() => acknowledged !== undefined, 10_000);
    expect(socketUrl).toBe(mintUrl.replace(/^http/, 'ws') + '/v1/ws');
    const subscribe = frames.find(
      (frame) => frame.method === 'subscribe' && frame.params.subId === acknowledged,
    );
    expect(subscribe?.params).toMatchObject({
      kind: 'proof_state',
      filters: expect.arrayContaining(ys),
    });
    expect((await coco.ops.send.get(id))?.state).toBe('pending');
    let finalized = false;
    coco.once('send:finalized', () => {
      finalized = true;
    });
    const signed = await wallet.signSwapPreview(await wallet.prepareSwapToReceive(inputs));
    expect(signed.inputs.find((proof) => proof.id.startsWith('02'))?.witness).toBeTruthy();
    const { keep } = await wallet.completeSwap(signed);
    expect(sumProofs(keep).toNumber()).toBe(15);
    expect(keep.every((proof) => proof.id === wallet.getKeyset().id)).toBe(true);
    await waitFor(() => finalized, 10_000);
    expect(blocked.length).toBeGreaterThan(0);
    expect(spent).toEqual(new Set(ys));
    expect((await coco.ops.send.get(id))?.state).toBe('finalized');
    for (const proof of inputs)
      expect((await repo.proofRepository.getProofBySecret(mintUrl, proof.secret))?.state).toBe(
        'spent',
      );
    return coco;
  } catch (error) {
    await coco?.dispose();
    throw error;
  } finally {
    transport.mockRestore();
  }
}

async function trackMixedProofs(repo: Repositories, rotate: (version: 'v2' | 'v3') => void) {
  const seed = crypto.getRandomValues(new Uint8Array(64));
  await repo.init();
  const requests = new MintRequestProvider({ disabled: true });
  const adapter = new MintAdapter(requests);
  const runner = new RepositoryCoreTransactionRunner(repo);
  const legacy = await mintEight('01');
  const before = await adapter.fetchMintMetadata(mintUrl, []);
  rotate('v3');
  const current = await mintEight('02');
  const after = await adapter.fetchMintMetadata(mintUrl, []);
  expect(after.keysets.find(({ id }) => id === legacy.proof.id)?.active).toBe(false);
  expect(after.advertisedKeysetIds).not.toContain(current.proof.id);
  expect(after.keysets.some(({ id }) => id.startsWith('02'))).toBe(false);

  // Simulate historical storage containing both keysets and a pre-rotation Coco snapshot.
  const keyset = current.wallet.getKeyset();
  await repo.keysetRepository.addKeyset(
    fromMintKeyset(mintUrl, keyset.toMintKeyset(), keyset.keys),
  );
  const { metadata } = await runner.run((tx) =>
    tx.mintMetadata.applyObservation(before, { trustNewMint: true }),
  );
  expect(metadata.keysets.map(({ id }) => id)).not.toContain(current.proof.id);
  const queries = new StoredMintQueries(repo.mintRepository, repo.keysetRepository);
  const stored = await queries.getMetadata(mintUrl);
  expect(stored?.keysets.map(({ id }) => id)).not.toContain(current.proof.id);
  const allKeys = await repo.keysetRepository.getKeysetsByMintUrl(mintUrl);
  expect(allKeys.map(({ id }) => id)).toContain(current.proof.id);
  const mintService = new MintService(repo.mintRepository, repo.keysetRepository, adapter, {
    transactionRunner: runner,
    queries: { getMetadata: async () => ({ mint: metadata.mint, keysets: allKeys }) },
  });
  const wallets = new WalletService(mintService, new SeedService(async () => seed), requests);
  const cached = await wallets.getWallet(mintUrl, unit);
  expect(cached.keyChain.getKeysets().map(({ id }) => id)).not.toContain(current.proof.id);
  expect(() =>
    decodeTokenWithKeysets({ mint: mintUrl, unit, proofs: [current.proof] }, allKeys),
  ).toThrow('BLS v3 keysets are not supported');

  const inputs = [legacy.proof, current.proof];
  const coco = await observeSend(repo, seed, current.wallet, inputs);
  try {
    const session = new CashuReceiveRemote(adapter, requests).open(metadata, unit);
    for (const inputProofs of [inputs, [...inputs].reverse()]) {
      const states = await session.checkProofStates(inputProofs);
      expect(states.map(({ Y, state }) => ({ Y, state }))).toEqual(
        inputProofs.map(({ secret, id }) => ({ Y: hashToCurveHex(secret, id), state: 'SPENT' })),
      );
      // A competing interrupted Receive planned different outputs. Only ordered SPENT
      // evidence and an empty Restore can conclusively roll it back.
      const id = 'receive-' + inputProofs[0]!.id.slice(0, 2);
      const keep = OutputData.createRandomData(15, legacy.wallet.getKeyset());
      await repo.receiveOperationRepository.create({
        id,
        mintUrl,
        unit,
        inputProofs,
        state: 'executing',
        createdAt: 1,
        updatedAt: 2,
        amount: Amount.from(16),
        fee: Amount.from(1),
        outputData: serializeOutputData({ keep, send: [] }),
      });
      expect((await coco.ops.receive.refresh(id)).state).toBe('rolled_back');
    }
  } finally {
    await coco.dispose();
  }
}

// This needs the runner's disposable mixed CDK mint and its private rotation command.
if (process.env.MINT_PROFILE === 'mixed') {
  it.each(['memory', 'sqlite'])(
    'mixed proof-state tracking over live NUT-17 (%s)',
    async (backend) => {
      const command = process.env.MINT_ROTATE_CMD;
      if (!command) throw new Error('Mixed mint requires MINT_ROTATE_CMD');
      const rotate = (version: 'v2' | 'v3') => {
        execFileSync(command, [version], { env: { ...process.env, CUSTOM_UNIT: unit } });
      };
      const database = backend === 'sqlite' ? new Database(':memory:') : undefined;
      try {
        const repo = database
          ? new SqlStorageRepositories({ database: new SqliteDb({ database }) })
          : new MemoryRepositories();
        await trackMixedProofs(repo, rotate);
      } finally {
        try {
          rotate('v2');
        } finally {
          database?.close();
        }
      }
    },
    60_000,
  );
}
