import { execFileSync } from 'node:child_process';
import { getEncodedToken, sumProofs, type Proof } from '@cashu/cashu-ts';
import { expect, it } from 'bun:test';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider, type MintRequestFn } from '../../infra/MintRequestProvider.ts';
import { fromMintKeyset } from '../../proofs/KeysetValidation.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { mintEight } from '../fixtures/MintEight.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';
import { v3ReceiveSession } from '../fixtures/V3Receive.ts';

const profile = process.env.MINT_PROFILE;
if (profile === 'mixed' || profile === 'v3') {
  it('Coco v3 Receive recovers a lost CDK Swap response without a second spend', async () => {
    const mintUrl = process.env.MINT_URL!;
    const rotate = (version: string) =>
      execFileSync(process.env.MINT_ROTATE_CMD!, [version], {
        env: { ...process.env, CUSTOM_UNIT: 'sat' },
      });
    const repo = new MemoryRepositories();
    await repo.init();
    const provider = new MintRequestProvider({ disabled: true });
    const adapter = new MintAdapter(provider);
    const legacy = profile === 'mixed' ? await mintEight(mintUrl, '01') : undefined;
    try {
      if (legacy) rotate('v3');
      const current = await mintEight(mintUrl, '02');
      const { mintInfo, keysets } = await adapter.fetchMintMetadata(mintUrl, []);
      await repo.mintRepository.addNewMint({
        mintUrl,
        name: 'CDK',
        trusted: true,
        mintInfo,
        createdAt: 1,
        updatedAt: Math.floor(Date.now() / 1000),
      });
      const inputs = legacy ? [legacy.proof, current.proof] : [current.proof];
      if (legacy) {
        const retired = keysets.find(({ id }) => id === legacy.proof.id)!;
        expect(retired.active).toBe(false);
        await repo.keysetRepository.addKeyset(retired);
      }
      const keyset = current.wallet.getKeyset();
      await repo.keysetRepository.addKeyset(
        fromMintKeyset(mintUrl, keyset.toMintKeyset(), keyset.keys),
      );
      const swaps: Record<string, unknown>[] = [];
      const send = provider.getRequestFn(mintUrl);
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
      offline = false;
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
