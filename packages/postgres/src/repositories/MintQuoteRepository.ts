import type {
  MintMethodRemoteState,
  MintQuote,
  MintQuoteRepository,
  QuoteIdentity,
} from '@cashu/coco-core/adapter';
import {
  deserializeAmount,
  deriveBolt11MintQuoteState,
  getMintQuoteAmount,
  getMintQuoteRemoteState,
  isMintQuotePending,
  isStatefulMintQuote,
  normalizeMintUrl,
  normalizeUnit,
  QuoteIdentityConflictError,
  serializeAmount,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber, toOptionalNumber } from './utils.ts';

type MintQuoteRow = {
  mint_url: string;
  method: string;
  quote_id: string;
  state: string | null;
  request: string;
  amount: string | null;
  unit: string;
  expiry: PostgresInt | null;
  pubkey: string | null;
  quote_data_json: string | null;
  amount_paid: string;
  amount_issued: string;
  remote_updated_at: PostgresInt | null;
  reusable: boolean;
  created_at: PostgresInt;
  updated_at: PostgresInt;
};

type SerializedQuoteData = {
  amount?: string | number;
  pubkey?: string;
};

function parseQuoteData(value: string | null | undefined): SerializedQuoteData {
  if (!value) return {};
  const parsed = JSON.parse(value);
  return parsed && typeof parsed === 'object' ? (parsed as SerializedQuoteData) : {};
}

function rowToQuote(row: MintQuoteRow): MintQuote {
  const quoteData = parseQuoteData(row.quote_data_json);
  if (row.method === 'onchain' || row.method === 'bolt12') {
    const pubkey = quoteData.pubkey ?? row.pubkey ?? '';
    const amountValue = quoteData.amount ?? row.amount ?? undefined;
    const amount =
      row.method === 'bolt12' && amountValue !== undefined
        ? deserializeAmount(amountValue)
        : undefined;
    return {
      mintUrl: row.mint_url,
      method: row.method,
      quoteId: row.quote_id,
      quote: row.quote_id,
      request: row.request,
      unit: row.unit,
      ...(amount !== undefined ? { amount } : {}),
      expiry: toOptionalNumber(row.expiry, 'expiry') ?? null,
      pubkey,
      reusable: true,
      amountPaid: deserializeAmount(row.amount_paid),
      amountIssued: deserializeAmount(row.amount_issued),
      remoteUpdatedAt: toOptionalNumber(row.remote_updated_at, 'remote_updated_at') ?? null,
      quoteData: {
        pubkey,
        ...(amount !== undefined ? { amount } : {}),
      },
      createdAt: toNumber(row.created_at, 'created_at'),
      updatedAt: toNumber(row.updated_at, 'updated_at'),
    } as MintQuote;
  }

  const amount = deserializeAmount(quoteData.amount ?? row.amount ?? 0);
  const amountPaid = deserializeAmount(row.amount_paid);
  const amountIssued = deserializeAmount(row.amount_issued);
  const state = deriveBolt11MintQuoteState(amountPaid, amountIssued);
  return {
    mintUrl: row.mint_url,
    method: 'bolt11',
    quoteId: row.quote_id,
    quote: row.quote_id,
    state,
    request: row.request,
    amount,
    unit: row.unit,
    expiry: toOptionalNumber(row.expiry, 'expiry') ?? null,
    pubkey: row.pubkey ?? undefined,
    reusable: false,
    amountPaid,
    amountIssued,
    remoteUpdatedAt: toOptionalNumber(row.remote_updated_at, 'remote_updated_at') ?? null,
    quoteData: { amount },
    createdAt: toNumber(row.created_at, 'created_at'),
    updatedAt: toNumber(row.updated_at, 'updated_at'),
  };
}

function serializeQuoteData(quote: MintQuote): string {
  if (isStatefulMintQuote(quote)) {
    return stringifyJson({ amount: serializeAmount(quote.quoteData.amount) });
  }

  if (quote.method === 'bolt12') {
    const amount = quote.quoteData.amount ?? quote.amount;
    return stringifyJson({
      pubkey: quote.quoteData.pubkey,
      ...(amount !== undefined ? { amount: serializeAmount(amount) } : {}),
    });
  }

  return stringifyJson({
    pubkey: quote.quoteData.pubkey,
  });
}

export class PostgresMintQuoteRepository implements MintQuoteRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async getMintQuoteById(identity: QuoteIdentity): Promise<MintQuote | null> {
    const mintUrl = normalizeMintUrl(identity.mintUrl);
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintQuoteRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_canonical_mint_quotes')}
        WHERE wallet_id = $1 AND mint_url = $2 AND quote_id = $3`,
        [this.scope.walletId, mintUrl, identity.quoteId],
      );
      if (rows.length > 1) {
        throw new QuoteIdentityConflictError(
          'mint',
          mintUrl,
          identity.quoteId,
          rows.map((row) => row.method),
        );
      }
      return rows[0] ? rowToQuote(rows[0]) : null;
    });
  }

  async getMintQuote(mintUrl: string, method: string, quoteId: string): Promise<MintQuote | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintQuoteRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_canonical_mint_quotes')}
        WHERE wallet_id = $1 AND mint_url = $2 AND method = $3 AND quote_id = $4`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), method, quoteId],
      );
      return rows[0] ? rowToQuote(rows[0]) : null;
    });
  }

  async upsertMintQuote(quote: MintQuote): Promise<void> {
    const now = Date.now();
    const mintUrl = normalizeMintUrl(quote.mintUrl);
    const amount = getMintQuoteAmount(quote);

    return this.scope.runWrite(async (tx) => {
      // A different method owns this identity if the guarded upsert returns no row.
      const { rows } = await tx.query<{ method: string }>(
        `INSERT INTO ${this.scope.qualify('coco_cashu_canonical_mint_quotes')} AS stored
          (wallet_id, mint_url, method, quote_id, state, request,
           amount, unit, expiry, pubkey, quote_data_json, amount_paid,
           amount_issued, remote_updated_at, reusable, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        ON CONFLICT (wallet_id, mint_url, quote_id) DO UPDATE SET
           state = EXCLUDED.state,
           request = EXCLUDED.request,
           amount = EXCLUDED.amount,
           unit = EXCLUDED.unit,
           expiry = EXCLUDED.expiry,
           pubkey = EXCLUDED.pubkey,
           quote_data_json = EXCLUDED.quote_data_json,
           amount_paid = EXCLUDED.amount_paid,
           amount_issued = EXCLUDED.amount_issued,
           remote_updated_at = EXCLUDED.remote_updated_at,
           reusable = EXCLUDED.reusable,
           updated_at = EXCLUDED.updated_at
        WHERE stored.wallet_id = $1 AND stored.method = EXCLUDED.method
        RETURNING method`,
        [
          this.scope.walletId,
          mintUrl,
          quote.method,
          quote.quoteId,
          getMintQuoteRemoteState(quote) ?? null,
          quote.request,
          amount ? serializeAmount(amount) : null,
          normalizeUnit(quote.unit),
          quote.expiry,
          quote.pubkey ?? null,
          serializeQuoteData(quote),
          serializeAmount(quote.amountPaid),
          serializeAmount(quote.amountIssued),
          quote.remoteUpdatedAt,
          quote.reusable,
          quote.createdAt,
          quote.updatedAt || now,
        ],
      );
      if (rows[0]) return;
      const { rows: owners } = await tx.query<{ method: string }>(
        `SELECT method FROM ${this.scope.qualify('coco_cashu_canonical_mint_quotes')}
         WHERE wallet_id = $1 AND mint_url = $2 AND quote_id = $3`,
        [this.scope.walletId, mintUrl, quote.quoteId],
      );
      const owner = owners[0];
      if (owner && owner.method !== quote.method) {
        throw new QuoteIdentityConflictError(
          'mint',
          mintUrl,
          quote.quoteId,
          [owner.method, quote.method],
          `Mint quote ${quote.quoteId} at ${mintUrl} already exists for method ${owner.method}`,
        );
      }
      throw new Error(
        `Mint quote ${quote.quoteId} for ${quote.method} at ${mintUrl} was not returned after persistence`,
      );
    });
  }

  async setMintQuoteState(
    mintUrl: string,
    method: string,
    quoteId: string,
    state: MintMethodRemoteState,
    observedAt = Date.now(),
  ): Promise<void> {
    // Only advance legacy BOLT11 accounting while no canonical timestamp is known.
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_canonical_mint_quotes')}
         SET state = CASE
               WHEN $5 = 'ISSUED' OR amount_issued = amount THEN 'ISSUED'
               WHEN $5 IN ('PAID', 'ISSUED') OR amount_paid = amount THEN 'PAID'
               ELSE 'UNPAID'
             END,
             amount_paid = CASE WHEN $5 IN ('PAID', 'ISSUED') THEN amount ELSE amount_paid END,
             amount_issued = CASE WHEN $5 = 'ISSUED' THEN amount ELSE amount_issued END,
             updated_at = GREATEST(updated_at, $6)
         WHERE wallet_id = $1 AND mint_url = $2 AND method = $3 AND quote_id = $4
           AND method = 'bolt11' AND amount IS NOT NULL AND remote_updated_at IS NULL
           AND (
             (amount_paid = '0' AND amount_issued = '0') OR
             (amount_paid = amount AND amount_issued = '0') OR
             (amount_paid = amount AND amount_issued = amount)
           )`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), method, quoteId, state, observedAt],
      );
    });
  }

  async getPendingMintQuotes(method?: string): Promise<MintQuote[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintQuoteRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_canonical_mint_quotes')}
        WHERE wallet_id = $1 ${method ? 'AND method = $2' : ''}`,
        method ? [this.scope.walletId, method] : [this.scope.walletId],
      );
      return rows.map(rowToQuote).filter(isMintQuotePending);
    });
  }
}
