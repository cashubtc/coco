import { Amount } from '@cashu/cashu-ts';
import type { LegacyMintQuoteRepository, MintQuote } from '@cashu/coco-core/adapter';
import { deserializeAmount, normalizeMintUrl } from '@cashu/coco-core/adapter';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toOptionalNumber } from './utils.ts';

interface LegacyMintQuoteRow {
  mint_url: string;
  quote: string;
  state: MintQuote<'bolt11'>['state'];
  request: string;
  amount: string;
  unit: string;
  expiry: PostgresInt | null;
  pubkey: string | null;
}

export class PostgresLegacyMintQuoteRepository implements LegacyMintQuoteRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async getPendingLegacyMintQuotes(mintUrl?: string): Promise<MintQuote[]> {
    const normalizedMintUrl = mintUrl ? normalizeMintUrl(mintUrl) : undefined;
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<LegacyMintQuoteRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_mint_quotes')}
         WHERE wallet_id = $1 AND state <> 'ISSUED' ${normalizedMintUrl ? 'AND mint_url = $2' : ''}`,
        normalizedMintUrl ? [this.scope.walletId, normalizedMintUrl] : [this.scope.walletId],
      );
      const now = Date.now();
      return rows.map((row) => {
        const amount = deserializeAmount(row.amount);
        return {
          mintUrl: row.mint_url,
          method: 'bolt11',
          quoteId: row.quote,
          quote: row.quote,
          state: row.state,
          request: row.request,
          amount,
          unit: row.unit,
          expiry: toOptionalNumber(row.expiry, 'expiry') ?? null,
          pubkey: row.pubkey ?? undefined,
          reusable: false,
          amountPaid: row.state === 'PAID' ? amount : Amount.zero(),
          amountIssued: Amount.zero(),
          remoteUpdatedAt: null,
          quoteData: { amount },
          createdAt: now,
          updatedAt: now,
        } satisfies MintQuote;
      });
    });
  }
}
