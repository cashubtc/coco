import { Wallet } from '@cashu/cashu-ts';
import { expect } from 'bun:test';

const unit = 'sat';

export async function mintEight(mintUrl: string, version: '01' | '02') {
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
