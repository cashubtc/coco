import { Amount, sumProofs, Wallet, type ProofState } from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import { WalletApi } from '../../api/WalletApi.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import { StoredBalanceQueries } from '../../proofs/BalanceQueries.ts';
import { fromMintKeyset } from '../../proofs/KeysetValidation.ts';
import { SeedService } from '../../services/SeedService.ts';
import { TokenService } from '../../services/TokenService.ts';
import { WalletRestoreService } from '../../services/WalletRestoreService.ts';
import { WalletService } from '../../services/WalletService.ts';
import { mapProofToCoreProof } from '../../utils.ts';
import { mintEight } from '../fixtures/MintEight.ts';
import { restoreStore } from '../fixtures/RestoreStore.ts';
import { rotate, seedV3Mint } from '../fixtures/V3Mint.ts';
import { v3ReceiveSession } from '../fixtures/V3Receive.ts';
import { captureSwaps, v3SendSession } from '../fixtures/V3Swap.ts';

const mintUrl = process.env.MINT_URL!;
// The mixed fixture rotates sat only.
const mixed = process.env.MINT_PROFILE === 'mixed' && !process.env.CUSTOM_UNIT;
const v3 = process.env.MINT_PROFILE === 'v3';
const unit = process.env.CUSTOM_UNIT || 'sat';
const fee = process.env.CUSTOM_UNIT ? 0 : 1;
const seed = () => crypto.getRandomValues(new Uint8Array(64));

// Seed only the CDK metadata below the admission gates. Use cashu-ts for the seed scan,
// WalletApi for Sweep (including unit selection), and the real Send and Receive coordinators.
function testWallet(adapter: 'memory' | 'sqlite', bytes = seed()) {
  const store = restoreStore(adapter);
  const provider = new MintRequestProvider({ disabled: true });
  const { request, swaps, network } = captureSwaps(provider.getRequestFn(mintUrl));
  const load = async () => bytes;
  return {
    swaps,
    network,
    close: store.close,
    async open() {
      const repo = await store.open();
      const receiver = v3ReceiveSession(repo, mintUrl, request, load);
      const mint = receiver.mintMetadataRefresh;
      const restore = new WalletRestoreService(
        receiver.receive,
        receiver.transactionRunner,
        provider,
      );
      const wallet = new WalletApi(
        mint,
        new WalletService(mint, new SeedService(load), provider),
        restore,
        receiver.service,
        new TokenService(mint),
        new StoredBalanceQueries(repo.proofRepository, repo.mintRepository),
      );
      return {
        repo,
        wallet,
        receive: receiver.api,
        send: v3SendSession(repo, request, load).api,
        async setup(current: Wallet, legacyId?: string) {
          const { keysets } = await seedV3Mint(repo, new MintAdapter(provider), current);
          if (legacyId) {
            const retired = keysets.find(({ id }) => id === legacyId)!;
            expect(retired.active).toBe(false);
            await repo.keysetRepository.addKeyset(retired);
          }
        },
        async restore(keysetId: string) {
          const scanner = new Wallet(mintUrl, { unit, bip39seed: bytes });
          await scanner.loadMint();
          await restore.restoreKeyset(mintUrl, scanner, keysetId, unit);
        },
      };
    },
  };
}

if (v3 && !process.env.CUSTOM_UNIT) {
  describe.each(['memory', 'sqlite'] as const)('Coco v3 Restore on %s', (adapter) => {
    it.each(['Restore first', 'Send recovery first'])(
      'keeps a split Send separate from change across Sessions (%s)',
      async (order) => {
        const sender = testWallet(adapter);
        try {
          const first = await sender.open();
          const { proof, wallet } = await mintEight(mintUrl, '02');
          await first.setup(wallet);
          await first.repo.proofRepository.saveProofs(
            mintUrl,
            mapProofToCoreProof(mintUrl, 'ready', [proof], { unit }),
          );
          const prepared = await first.send.prepare({ mintUrl, amount: 5 });
          expect(prepared.inputAmount.toNumber()).toBe(8);
          expect(prepared.fee.toNumber()).toBe(1);
          const counter = await first.repo.counterRepository.getCounter(mintUrl, proof.id);
          sender.network.interrupt = 'after';
          await expect(first.send.execute(prepared)).rejects.toThrow('lost response');
          expect((await first.send.get(prepared.id))?.state).toBe('executing');
          expect(await wallet.checkProofsStates([proof])).toMatchObject([{ state: 'SPENT' }]);

          sender.network.interrupt = 'none';
          const restart = await sender.open();
          if (order === 'Restore first') {
            await restart.restore(proof.id);
            await restart.restore(proof.id);
          }
          expect(await restart.wallet.balances.total()).toMatchObject({
            spendable: Amount.zero(),
            reserved: Amount.from(8),
            total: Amount.from(8),
          });
          await restart.send.recovery.run();
          const pending = await restart.send.get(prepared.id);
          if (pending?.state !== 'pending' || !pending.token)
            throw new Error('Expected pending token');
          expect(sumProofs(pending.token.proofs).toNumber()).toBe(5);
          await restart.restore(proof.id);
          await restart.send.recovery.run();
          expect(await restart.send.get(prepared.id)).toEqual(pending);
          expect(await restart.wallet.balances.total()).toMatchObject({
            spendable: Amount.from(2),
            reserved: Amount.zero(),
            total: Amount.from(2),
          });
          const outgoing = await restart.repo.proofRepository.getInflightProofs([mintUrl]);
          expect(outgoing.map((p) => p.secret).sort()).toEqual(
            pending.token.proofs.map((p) => p.secret).sort(),
          );
          expect(outgoing.every((p) => p.createdByOperationId === prepared.id)).toBe(true);
          expect(await restart.repo.counterRepository.getCounter(mintUrl, proof.id)).toEqual(
            counter,
          );
          expect(sender.swaps).toHaveLength(1);
        } finally {
          sender.close();
        }
      },
      60_000,
    );
  });

  it('Coco v3 Sweep recovers a lost Receive response after reopening SQLite exactly once', async () => {
    const source = seed();
    const destination = testWallet('sqlite');
    try {
      const { proof, wallet } = await mintEight(mintUrl, '02', { seed: source, counter: 1 });
      const first = await destination.open();
      await first.setup(wallet);
      destination.network.interrupt = 'after';
      const report = await first.wallet.sweep(mintUrl, source);
      const result = report.keysets[0];
      expect(result?.status).toBe('unresolved');
      if (result?.status !== 'unresolved') throw new Error('Expected interrupted Receive');
      const id = result.receiveOperationId;
      expect((await first.receive.get(id))?.state).toBe('executing');
      expect((await first.wallet.balances.total()).total.toNumber()).toBe(0);
      expect(await wallet.checkProofsStates([proof])).toMatchObject([{ state: 'SPENT' }]);

      destination.network.interrupt = 'none';
      const restart = await destination.open();
      await restart.receive.recovery.run();
      const received = await restart.receive.get(id);
      expect(received).toMatchObject({
        state: 'finalized',
        amount: Amount.from(8),
        fee: Amount.from(1),
      });
      expect((await restart.wallet.balances.total()).spendable.toNumber()).toBe(7);
      await restart.receive.recovery.run();
      await restart.restore(proof.id);
      expect((await restart.wallet.sweep(mintUrl, source)).keysets).toMatchObject([
        { status: 'noop' },
      ]);
      expect((await restart.wallet.balances.total()).total.toNumber()).toBe(7);
      expect(await restart.repo.receiveOperationRepository.getByMintUrl(mintUrl)).toHaveLength(1);
      expect(destination.swaps).toHaveLength(1);
    } finally {
      destination.close();
    }
  }, 60_000);

  it('Coco v3 Restore keeps a mint-held proof pending and Sweep exchanges only the available proof', async () => {
    const bytes = seed();
    const source = testWallet('memory', bytes);
    const destination = testWallet('memory');
    const original = globalThis.fetch;
    try {
      const { wallet, proof } = await mintEight(mintUrl, '02', { seed: bytes, counter: 0 });
      const held = await mintEight(mintUrl, '02', { seed: bytes, counter: 1 });
      const [observation] = await wallet.checkProofsStates([held.proof]);
      // FakeWallet settles immediately. Change just one observation at the HTTP boundary.
      globalThis.fetch = (async (input, init) => {
        const response = await original(input, init);
        const url = input instanceof Request ? input.url : String(input);
        if (url !== mintUrl + '/v1/checkstate' || !response.ok) return response;
        const body = (await response.json()) as { states: ProofState[] };
        for (const state of body.states) {
          if (state.Y === observation!.Y) state.state = 'PENDING';
        }
        return Response.json(body);
      }) as typeof fetch;

      const from = await source.open();
      await from.setup(wallet);
      await from.restore(proof.id);
      await from.restore(proof.id);
      expect((await from.wallet.balances.total()).total.toNumber()).toBe(8);
      expect(
        (await from.repo.proofRepository.getProofBySecret(mintUrl, held.proof.secret))?.state,
      ).toBe('pending');
      const to = await destination.open();
      await to.setup(wallet);
      const report = await to.wallet.sweep(mintUrl, bytes);
      expect(report.keysets).toMatchObject([
        {
          status: 'transferred',
          received: Amount.from(7),
          pending: { count: 1, amount: Amount.from(8) },
        },
      ]);
      globalThis.fetch = original;
      expect(await wallet.checkProofsStates([proof, held.proof])).toMatchObject([
        { state: 'SPENT' },
        { state: 'UNSPENT' },
      ]);
    } finally {
      globalThis.fetch = original;
      source.close();
      destination.close();
    }
  }, 60_000);
}

if (v3 || mixed) {
  it('Coco v3 Restore spends deterministic proofs from a fresh SQLite store after reopening', async () => {
    const bytes = seed();
    const restored = testWallet('sqlite', bytes);
    try {
      const legacy = mixed
        ? await mintEight(mintUrl, '01', { seed: bytes, counter: 2 })
        : undefined;
      if (mixed) rotate('v3');
      const { proof, wallet } = await mintEight(mintUrl, '02', { seed: bytes, counter: 6, unit });
      const first = await restored.open();
      await first.setup(wallet, legacy?.proof.id);
      if (legacy) {
        await first.restore(legacy.proof.id);
        expect(
          (await first.repo.counterRepository.getCounter(mintUrl, legacy.proof.id))?.counter,
        ).toBe(3);
      }
      await first.restore(proof.id);
      expect((await first.repo.counterRepository.getCounter(mintUrl, proof.id))?.counter).toBe(7);
      const restart = await restored.open();
      const total = mixed ? 16 : 8;
      const amount = total - fee - 2;
      const balance = () => restart.wallet.balances.total({ units: [unit] });
      expect((await balance()).spendable.toNumber()).toBe(total);
      const prepared = await restart.send.prepare({ mintUrl, amount, unit });
      expect(prepared.inputAmount.toNumber()).toBe(total);
      const counter = await restart.repo.counterRepository.getCounter(mintUrl, proof.id);
      expect(counter!.counter).toBeGreaterThan(7);
      await restart.restore(proof.id);
      expect(await restart.repo.counterRepository.getCounter(mintUrl, proof.id)).toEqual(counter);
      expect((await balance()).reserved.toNumber()).toBe(total);
      const { token } = await restart.send.execute(prepared);
      expect(sumProofs(token.proofs).toNumber()).toBe(amount);
      expect(token.proofs.every((p) => p.id === proof.id)).toBe(true);
      expect((await balance()).spendable.toNumber()).toBe(2);
      expect(await wallet.checkProofsStates([proof])).toMatchObject([{ state: 'SPENT' }]);
    } finally {
      restored.close();
      if (mixed) rotate('v2');
    }
  }, 60_000);

  it('Coco v3 Sweep exchanges selected keysets through Receive at their input fees', async () => {
    const source = seed();
    const destination = testWallet('memory');
    try {
      const legacy = mixed
        ? await mintEight(mintUrl, '01', { seed: source, counter: 0 })
        : undefined;
      if (mixed) rotate('v3');
      const { wallet, proof } = await mintEight(mintUrl, '02', { seed: source, counter: 0, unit });
      const session = await destination.open();
      await session.setup(wallet, legacy?.proof.id);
      const excluded =
        unit !== 'sat' ? await mintEight(mintUrl, '02', { seed: source, counter: 0 }) : undefined;
      if (excluded) {
        const sat = excluded.wallet.getKeyset();
        await session.repo.keysetRepository.addKeyset(
          fromMintKeyset(mintUrl, sat.toMintKeyset(), sat.keys),
        );
      }
      const inputs = legacy ? [legacy.proof, proof] : [proof];
      const options = { units: [unit.toUpperCase()] };
      const report = await session.wallet.sweep(mintUrl, source, options);
      expect(report.keysets).toHaveLength(inputs.length);
      for (const input of inputs) {
        const result = report.keysets.find((entry) => entry.keysetId === input.id);
        expect(result).toMatchObject({
          unit,
          status: 'transferred',
          fee: Amount.from(fee),
          received: Amount.from(8 - fee),
        });
        if (result?.status !== 'transferred') throw new Error('Expected transferred keyset');
        const operation = await session.receive.get(result.receiveOperationId);
        expect(operation?.state).toBe('finalized');
        expect(operation?.inputProofs.map((p) => p.secret)).toEqual([input.secret]);
      }
      if (excluded) {
        expect(await excluded.wallet.checkProofsStates([excluded.proof])).toMatchObject([
          { state: 'UNSPENT' },
        ]);
      }
      const repeat = await session.wallet.sweep(mintUrl, source, options);
      expect(repeat.keysets.map((k) => k.status)).toEqual(inputs.map(() => 'noop'));
      const credited = await session.repo.proofRepository.getAvailableProofs(mintUrl);
      expect(credited.every((p) => p.id === proof.id && p.unit === unit && p.spend_info?.k)).toBe(
        true,
      );
      expect(sumProofs(credited).toNumber()).toBe(inputs.length * (8 - fee));
      expect(destination.swaps).toHaveLength(inputs.length);
    } finally {
      destination.close();
      if (mixed) rotate('v2');
    }
  }, 60_000);
}
