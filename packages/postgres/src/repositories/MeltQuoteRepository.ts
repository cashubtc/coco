import type { MeltQuote, MeltQuoteRepository, QuoteIdentity } from '@cashu/coco-core/adapter';
import {
  deserializeAmount,
  deserializeBlindedSignatures,
  normalizeMintUrl,
  normalizeUnit,
  QuoteIdentityConflictError,
  serializeAmount,
  serializeBlindedSignatures,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber, toOptionalNumber } from './utils.ts';

type MeltQuoteRow = {
  mint_url: string;
  method: string;
  quote_id: string;
  state: string;
  request: string;
  amount: string;
  unit: string;
  fee_reserve: string | null;
  expiry: PostgresInt;
  payment_preimage: string | null;
  fee_options_json: string | null;
  outpoint: string | null;
  change_json: string | null;
  last_observed_remote_state: string | null;
  last_observed_remote_state_at: PostgresInt | null;
  created_at: PostgresInt;
  updated_at: PostgresInt;
};

function rowToQuote(row: MeltQuoteRow): MeltQuote {
  const base = {
    mintUrl: row.mint_url,
    method: row.method as MeltQuote['method'],
    quoteId: row.quote_id,
    quote: row.quote_id,
    state: row.state as MeltQuote['state'],
    request: row.request,
    amount: deserializeAmount(row.amount),
    unit: row.unit,
    expiry: toNumber(row.expiry, 'expiry'),
    change: row.change_json ? deserializeBlindedSignatures(JSON.parse(row.change_json)) : undefined,
    lastObservedRemoteState: (row.last_observed_remote_state ?? undefined) as
      | MeltQuote['state']
      | undefined,
    lastObservedRemoteStateAt: toOptionalNumber(
      row.last_observed_remote_state_at,
      'last_observed_remote_state_at',
    ),
    createdAt: toNumber(row.created_at, 'created_at'),
    updatedAt: toNumber(row.updated_at, 'updated_at'),
  };

  if (row.method === 'onchain') {
    const feeOptions = row.fee_options_json ? JSON.parse(row.fee_options_json) : undefined;
    if (!Array.isArray(feeOptions) || feeOptions.length === 0) {
      throw new Error(`Stored onchain melt quote ${row.quote_id} is missing fee_options`);
    }
    return {
      ...base,
      method: 'onchain',
      fee_options: feeOptions.map((option) => ({
        ...option,
        fee_reserve: deserializeAmount(option.fee_reserve),
      })),
      outpoint: row.outpoint ?? undefined,
    } satisfies MeltQuote<'onchain'>;
  }

  if (row.fee_reserve === null || row.fee_reserve === undefined) {
    throw new Error(`Stored BOLT melt quote ${row.quote_id} is missing fee_reserve`);
  }

  return {
    ...base,
    method: row.method as 'bolt11' | 'bolt12',
    fee_reserve: deserializeAmount(row.fee_reserve),
    payment_preimage: row.payment_preimage ?? undefined,
  } satisfies MeltQuote<'bolt11' | 'bolt12'>;
}

export class PostgresMeltQuoteRepository implements MeltQuoteRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async getMeltQuoteById(identity: QuoteIdentity): Promise<MeltQuote | null> {
    const mintUrl = normalizeMintUrl(identity.mintUrl);
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MeltQuoteRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_melt_quotes')}
        WHERE wallet_id = $1 AND mint_url = $2 AND quote_id = $3`,
        [this.scope.walletId, mintUrl, identity.quoteId],
      );
      if (rows.length > 1) {
        throw new QuoteIdentityConflictError(
          'melt',
          mintUrl,
          identity.quoteId,
          rows.map((row) => row.method),
        );
      }
      return rows[0] ? rowToQuote(rows[0]) : null;
    });
  }

  async getMeltQuote(mintUrl: string, method: string, quoteId: string): Promise<MeltQuote | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MeltQuoteRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_melt_quotes')}
        WHERE wallet_id = $1 AND mint_url = $2 AND method = $3 AND quote_id = $4`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), method, quoteId],
      );
      return rows[0] ? rowToQuote(rows[0]) : null;
    });
  }

  async upsertMeltQuote(quote: MeltQuote): Promise<MeltQuote> {
    const now = Date.now();
    const mintUrl = normalizeMintUrl(quote.mintUrl);

    return this.scope.runWrite(async (tx) => {
      // A different method owns this identity if the guarded upsert returns no row.
      const { rows } = await tx.query<MeltQuoteRow>(
        `INSERT INTO ${this.scope.qualify('coco_cashu_melt_quotes')} AS stored
          (wallet_id, mint_url, method, quote_id, state, request,
           amount, unit, fee_reserve, expiry, payment_preimage, fee_options_json,
           outpoint, change_json, last_observed_remote_state, last_observed_remote_state_at, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
        ON CONFLICT (wallet_id, mint_url, quote_id) DO UPDATE SET
           state = EXCLUDED.state,
           request = EXCLUDED.request,
           amount = EXCLUDED.amount,
           unit = EXCLUDED.unit,
           fee_reserve = EXCLUDED.fee_reserve,
           expiry = EXCLUDED.expiry,
           payment_preimage = EXCLUDED.payment_preimage,
           fee_options_json = EXCLUDED.fee_options_json,
           outpoint = EXCLUDED.outpoint,
           change_json = EXCLUDED.change_json,
           last_observed_remote_state = EXCLUDED.last_observed_remote_state,
           last_observed_remote_state_at = EXCLUDED.last_observed_remote_state_at,
           updated_at = EXCLUDED.updated_at
        WHERE stored.wallet_id = $1 AND stored.method = EXCLUDED.method
        RETURNING *`,
        [
          this.scope.walletId,
          mintUrl,
          quote.method,
          quote.quoteId,
          quote.state,
          quote.request,
          serializeAmount(quote.amount),
          normalizeUnit(quote.unit),
          quote.method === 'onchain' ? null : serializeAmount(quote.fee_reserve),
          quote.expiry,
          quote.method === 'onchain' ? null : (quote.payment_preimage ?? null),
          quote.method === 'onchain'
            ? stringifyJson(
                quote.fee_options.map((option) => ({
                  ...option,
                  fee_reserve: serializeAmount(option.fee_reserve),
                })),
              )
            : null,
          quote.method === 'onchain' ? (quote.outpoint ?? null) : null,
          quote.change ? stringifyJson(serializeBlindedSignatures(quote.change)) : null,
          quote.lastObservedRemoteState ?? quote.state,
          quote.lastObservedRemoteStateAt ?? now,
          quote.createdAt,
          quote.updatedAt || now,
        ],
      );
      if (rows[0]) return rowToQuote(rows[0]);
      const { rows: owners } = await tx.query<{ method: string }>(
        `SELECT method FROM ${this.scope.qualify('coco_cashu_melt_quotes')}
         WHERE wallet_id = $1 AND mint_url = $2 AND quote_id = $3`,
        [this.scope.walletId, mintUrl, quote.quoteId],
      );
      const owner = owners[0];
      if (owner && owner.method !== quote.method) {
        throw new QuoteIdentityConflictError(
          'melt',
          mintUrl,
          quote.quoteId,
          [owner.method, quote.method],
          `Melt quote ${quote.quoteId} at ${mintUrl} already exists for method ${owner.method}`,
        );
      }
      throw new Error(
        `Melt quote ${quote.quoteId} for ${quote.method} at ${mintUrl} was not returned after persistence`,
      );
    });
  }

  async getPendingMeltQuotes(method?: string): Promise<MeltQuote[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MeltQuoteRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_melt_quotes')}
        WHERE wallet_id = $1 AND state <> 'PAID' ${method ? 'AND method = $2' : ''}`,
        method ? [this.scope.walletId, method] : [this.scope.walletId],
      );
      return rows.map(rowToQuote);
    });
  }
}
