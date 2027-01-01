import {
  Amount,
  MemoryRepositories,
  meltQuoteFromBolt11Response,
  type CoreProof,
  type Manager,
} from '@cashu/coco-core';
import { cleanup } from '@testing-library/react';
import { onTestFinished } from 'vitest';
import {
  testMintInfo,
  testMintKeypairs,
  testMintKeysetId,
} from '../../../core/test/fixtures/MintMetadata';
import { openSession } from './session';

// jsdom borrows Node's TextEncoder. Its byte arrays fail cashu-ts's instanceof check
// in jsdom's realm when a wallet creates deterministic outputs.
function installJsdomTextEncoder() {
  const Encoder = globalThis.TextEncoder;
  if (new Encoder().encode() instanceof Uint8Array) return;
  globalThis.TextEncoder = class extends Encoder {
    override encode(input?: string) {
      return new Uint8Array(super.encode(input));
    }
  };
  onTestFinished(() => {
    globalThis.TextEncoder = Encoder;
  });
}

/** Fund a test session for local preparation and dispose it after unmounting its observers. */
export async function fundedWallet(
  repo = new MemoryRepositories(),
  amounts: readonly number[] = [8, 4, 2, 1],
) {
  installJsdomTextEncoder();
  const mintUrl = 'https://mint.test';
  const id = testMintKeysetId();
  const now = Math.floor(Date.now() / 1000);
  const bolt11 = { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false };
  await repo.mintRepository.addNewMint({
    mintUrl,
    name: 'Test Mint',
    trusted: true,
    mintInfo: { ...testMintInfo, nuts: { ...testMintInfo.nuts, '4': bolt11, '5': bolt11 } },
    createdAt: now,
    updatedAt: now,
  });
  await repo.keysetRepository.addKeyset({
    mintUrl,
    id,
    active: true,
    unit: 'sat',
    feePpk: 0,
    keypairs: testMintKeypairs,
  });
  const proofs: CoreProof[] = amounts.map((value, i) => ({
    mintUrl,
    id,
    amount: Amount.from(value),
    unit: 'sat',
    secret: `input-${i}`,
    C: testMintKeypairs['1'],
    state: 'ready',
  }));
  await repo.proofRepository.saveProofs(mintUrl, proofs);
  const manager = await openSession(repo, crypto.getRandomValues(new Uint8Array(64)));
  onTestFinished(async () => {
    cleanup();
    await manager.dispose();
  });
  return { manager, repo, mintUrl, proofs };
}

export function saveMintQuote(manager: Manager, mintUrl: string, quoteId = 'mint') {
  return manager.quotes.mint.import({
    mintUrl,
    method: 'bolt11',
    quote: {
      quote: quoteId,
      request: 'lnbc1test',
      amount: Amount.from(8),
      unit: 'sat',
      expiry: 4_102_444_800,
      state: 'UNPAID',
    },
  });
}

export async function saveMeltQuote(repo: MemoryRepositories, mintUrl: string, quoteId = 'melt') {
  const quote = meltQuoteFromBolt11Response(mintUrl, {
    quote: quoteId,
    request: 'lnbc1test',
    amount: Amount.from(8),
    fee_reserve: Amount.zero(),
    unit: 'sat',
    state: 'UNPAID',
    expiry: 9_999_999_999,
    payment_preimage: null,
  });
  await repo.meltQuoteRepository.upsertMeltQuote(quote);
  return quote;
}
