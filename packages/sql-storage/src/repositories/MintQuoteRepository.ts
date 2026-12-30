import {
  deserializeAmount,
  deriveBolt11MintQuoteState,
  getMintQuoteAmount,
  getMintQuoteRemoteState,
  isMintQuotePending,
  isStatefulMintQuote,
  normalizeMintUrl,
  QuoteIdentityConflictError,
  serializeAmount,
  stringifyJson,
  type MintMethodRemoteState,
  type MintQuote,
  type MintQuoteRepository,
  type MintQuoteRef,
  type QuoteIdentity,
} from '@cashu/coco-core/adapter';
import type { SqlDatabase } from '../index.ts';

type MintQuoteRow = {
  mintUrl: string;
  method: string;
  quoteId: string;
  state: string | null;
  request: string;
  amount: string | number | null;
  unit: string;
  expiry: number | null;
  pubkey?: string | null;
  quoteDataJson?: string | null;
  amountPaid: string | number;
  amountIssued: string | number;
  remoteUpdatedAt: number | null;
  reusable: number;
  createdAt: number;
  updatedAt: number;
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

function rowToMintQuote(row: MintQuoteRow): MintQuote {
  const quoteData = parseQuoteData(row.quoteDataJson);
  if (row.method === 'onchain' || row.method === 'bolt12') {
    const pubkey = quoteData.pubkey ?? row.pubkey ?? '';
    const amountValue = quoteData.amount ?? row.amount ?? undefined;
    const amount =
      row.method === 'bolt12' && amountValue !== undefined
        ? deserializeAmount(amountValue)
        : undefined;
    return {
      mintUrl: row.mintUrl,
      method: row.method,
      quoteId: row.quoteId,
      quote: row.quoteId,
      request: row.request,
      unit: row.unit,
      ...(amount !== undefined ? { amount } : {}),
      expiry: row.expiry,
      pubkey,
      reusable: true,
      amountPaid: deserializeAmount(row.amountPaid),
      amountIssued: deserializeAmount(row.amountIssued),
      remoteUpdatedAt: row.remoteUpdatedAt,
      quoteData: {
        pubkey,
        ...(amount !== undefined ? { amount } : {}),
      },
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    } as MintQuote;
  }

  const amount = deserializeAmount(quoteData.amount ?? row.amount ?? 0);
  const amountPaid = deserializeAmount(row.amountPaid);
  const amountIssued = deserializeAmount(row.amountIssued);
  const state = deriveBolt11MintQuoteState(amountPaid, amountIssued);
  return {
    mintUrl: row.mintUrl,
    method: 'bolt11',
    quoteId: row.quoteId,
    quote: row.quoteId,
    state,
    request: row.request,
    amount,
    unit: row.unit,
    expiry: row.expiry,
    pubkey: row.pubkey ?? undefined,
    reusable: false,
    amountPaid,
    amountIssued,
    remoteUpdatedAt: row.remoteUpdatedAt,
    quoteData: { amount },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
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

export class SqliteMintQuoteRepository implements MintQuoteRepository {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  async getMintQuoteById(identity: QuoteIdentity): Promise<MintQuote | null> {
    const normalizedMintUrl = normalizeMintUrl(identity.mintUrl);
    const rows = await this.db.all<MintQuoteRow>(
      `SELECT mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey,
              quoteDataJson, amountPaid, amountIssued, remoteUpdatedAt, reusable,
              createdAt, updatedAt
       FROM coco_cashu_canonical_mint_quotes
       WHERE mintUrl = ? AND quoteId = ?`,
      [normalizedMintUrl, identity.quoteId],
    );
    if (rows.length > 1) {
      throw new QuoteIdentityConflictError(
        'mint',
        normalizedMintUrl,
        identity.quoteId,
        rows.map((row) => row.method),
      );
    }
    return rows[0] ? rowToMintQuote(rows[0]) : null;
  }

  async getMintQuote(mintUrl: string, method: string, quoteId: string): Promise<MintQuote | null> {
    const row = await this.db.get<MintQuoteRow>(
      `SELECT mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey,
              quoteDataJson, amountPaid, amountIssued, remoteUpdatedAt, reusable,
              createdAt, updatedAt
       FROM coco_cashu_canonical_mint_quotes
       WHERE mintUrl = ? AND method = ? AND quoteId = ? LIMIT 1`,
      [normalizeMintUrl(mintUrl), method, quoteId],
    );
    return row ? rowToMintQuote(row) : null;
  }

  async getMintQuoteReservation(quote: MintQuoteRef): Promise<string | null> {
    const row = await this.db.get<{ usedByOperationId: string | null }>(
      `SELECT usedByOperationId FROM coco_cashu_canonical_mint_quotes
       WHERE mintUrl = ? AND method = ? AND quoteId = ?`,
      [normalizeMintUrl(quote.mintUrl), quote.method, quote.quoteId],
    );
    return row?.usedByOperationId ?? null;
  }

  async reserveMintQuote(quote: MintQuoteRef, operationId: string): Promise<boolean> {
    const result = await this.db.run(
      `UPDATE coco_cashu_canonical_mint_quotes SET usedByOperationId = ?
       WHERE mintUrl = ? AND method = ? AND quoteId = ? AND usedByOperationId IS NULL`,
      [operationId, normalizeMintUrl(quote.mintUrl), quote.method, quote.quoteId],
    );
    return result.changes === 1;
  }

  async releaseMintQuote(quote: MintQuoteRef, operationId: string): Promise<boolean> {
    const result = await this.db.run(
      `UPDATE coco_cashu_canonical_mint_quotes SET usedByOperationId = NULL
       WHERE mintUrl = ? AND method = ? AND quoteId = ? AND usedByOperationId = ?`,
      [normalizeMintUrl(quote.mintUrl), quote.method, quote.quoteId, operationId],
    );
    return result.changes === 1;
  }

  async upsertMintQuote(quote: MintQuote): Promise<void> {
    const now = Date.now();
    const normalizedMintUrl = normalizeMintUrl(quote.mintUrl);
    const identityOwner = await this.getMintQuoteById({
      mintUrl: normalizedMintUrl,
      quoteId: quote.quoteId,
    });
    if (identityOwner && identityOwner.method !== quote.method) {
      throw new QuoteIdentityConflictError(
        'mint',
        normalizedMintUrl,
        quote.quoteId,
        [identityOwner.method, quote.method],
        `Mint quote ${quote.quoteId} at ${normalizedMintUrl} already exists for method ${identityOwner.method}`,
      );
    }
    const state = getMintQuoteRemoteState(quote) ?? null;
    const amount = getMintQuoteAmount(quote);
    await this.db.run(
      `INSERT INTO coco_cashu_canonical_mint_quotes
         (mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey, quoteDataJson,
          amountPaid, amountIssued, remoteUpdatedAt, reusable, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mintUrl, method, quoteId) DO UPDATE SET
         state=excluded.state,
         request=excluded.request,
         amount=excluded.amount,
         unit=excluded.unit,
         expiry=excluded.expiry,
         pubkey=excluded.pubkey,
         quoteDataJson=excluded.quoteDataJson,
         amountPaid=excluded.amountPaid,
         amountIssued=excluded.amountIssued,
         remoteUpdatedAt=excluded.remoteUpdatedAt,
         reusable=excluded.reusable,
         updatedAt=excluded.updatedAt`,
      [
        normalizedMintUrl,
        quote.method,
        quote.quoteId,
        state,
        quote.request,
        amount ? serializeAmount(amount) : null,
        quote.unit,
        quote.expiry,
        quote.pubkey ?? null,
        serializeQuoteData(quote),
        serializeAmount(quote.amountPaid),
        serializeAmount(quote.amountIssued),
        quote.remoteUpdatedAt,
        quote.reusable ? 1 : 0,
        quote.createdAt,
        quote.updatedAt || now,
      ],
    );
  }

  async setMintQuoteState(
    mintUrl: string,
    method: string,
    quoteId: string,
    state: MintMethodRemoteState,
    observedAt = Date.now(),
  ): Promise<void> {
    // Keep this legacy fallback in one conditional statement. Canonical snapshots carry
    // remoteUpdatedAt, so a concurrent fallback becomes a no-op instead of overwriting accounting.
    await this.db.run(
      `UPDATE coco_cashu_canonical_mint_quotes
       SET state = CASE
             WHEN ? = 'ISSUED' OR amountIssued = amount THEN 'ISSUED'
             WHEN ? IN ('PAID', 'ISSUED') OR amountPaid = amount THEN 'PAID'
             ELSE 'UNPAID'
           END,
           amountPaid = CASE WHEN ? IN ('PAID', 'ISSUED') THEN amount ELSE amountPaid END,
           amountIssued = CASE WHEN ? = 'ISSUED' THEN amount ELSE amountIssued END,
           updatedAt = CASE WHEN updatedAt > ? THEN updatedAt ELSE ? END
       WHERE mintUrl = ? AND method = ? AND quoteId = ?
         AND method = 'bolt11'
         AND amount IS NOT NULL
         AND remoteUpdatedAt IS NULL
         AND (
           (amountPaid = '0' AND amountIssued = '0') OR
           (amountPaid = amount AND amountIssued = '0') OR
           (amountPaid = amount AND amountIssued = amount)
         )`,
      [
        state,
        state,
        state,
        state,
        observedAt,
        observedAt,
        normalizeMintUrl(mintUrl),
        method,
        quoteId,
      ],
    );
  }

  async getPendingMintQuotes(method?: string): Promise<MintQuote[]> {
    const rows = await this.db.all<MintQuoteRow>(
      `SELECT mintUrl, method, quoteId, state, request, amount, unit, expiry, pubkey,
              quoteDataJson, amountPaid, amountIssued, remoteUpdatedAt, reusable,
              createdAt, updatedAt
       FROM coco_cashu_canonical_mint_quotes
       ${method ? 'WHERE method = ?' : ''}`,
      method ? [method] : [],
    );
    return rows.map(rowToMintQuote).filter(isMintQuotePending);
  }
}
