import { execFileSync } from 'node:child_process';
import type { Wallet } from '@cashu/cashu-ts';
import type { MintAdapter } from '../../infra/MintAdapter.ts';
import { fromMintKeyset } from '../../proofs/KeysetValidation.ts';
import type { Repositories } from '../../repositories';

const mintUrl = process.env.MINT_URL!;

export function rotate(version: 'v2' | 'v3') {
  execFileSync(process.env.MINT_ROTATE_CMD!, [version], {
    env: { ...process.env, CUSTOM_UNIT: 'sat' },
  });
}

export async function seedV3Mint(repo: Repositories, adapter: MintAdapter, wallet: Wallet) {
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
