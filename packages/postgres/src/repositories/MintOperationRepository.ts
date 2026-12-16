import type {
  MintOperation,
  MintOperationRepository,
  MintOperationState,
} from '@cashu/coco-core/adapter';
import {
  deserializeAmount,
  normalizeMintUrl,
  normalizeUnit,
  serializeAmount,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresValue } from '../database.ts';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber, toOptionalNumber } from './utils.ts';

interface MintOperationRow {
  id: string;
  mint_url: string;
  quote_id: string | null;
  state: MintOperationState;
  created_at: PostgresInt;
  updated_at: PostgresInt;
  error: string | null;
  method: MintOperation['method'];
  method_data_json: string;
  amount: string | null;
  unit: string | null;
  request: string | null;
  expiry: PostgresInt | null;
  pubkey: string | null;
  terminal_failure_json: string | null;
  output_data_json: string | null;
}

const MINT_OPERATION_COLUMNS = `id, mint_url, quote_id, state, created_at, updated_at, error, method,
  method_data_json, amount, unit, request, expiry, pubkey, terminal_failure_json, output_data_json`;

const requireQuoteId = (row: MintOperationRow): string => {
  if (!row.quote_id || row.quote_id.trim() === '') {
    throw new Error(`MintOperation ${row.id} is missing required quoteId`);
  }

  return row.quote_id;
};

const rowToOperation = (row: MintOperationRow): MintOperation => {
  const base = {
    quoteId: requireQuoteId(row),
    amount: deserializeAmount(row.amount ?? 0),
    unit: row.unit ?? '',
    id: row.id,
    mintUrl: row.mint_url,
    method: row.method,
    methodData: JSON.parse(row.method_data_json) as MintOperation['methodData'],
    createdAt: toNumber(row.created_at, 'created_at') * 1000,
    updatedAt: toNumber(row.updated_at, 'updated_at') * 1000,
    error: row.error ?? undefined,
    ...(row.terminal_failure_json
      ? {
          terminalFailure: JSON.parse(
            row.terminal_failure_json,
          ) as MintOperation['terminalFailure'],
        }
      : {}),
  };

  if (row.state === 'init') return { ...base, state: 'init' };

  return {
    ...base,
    state: row.state,
    request: row.request ?? '',
    expiry: toOptionalNumber(row.expiry, 'expiry') ?? null,
    pubkey: row.pubkey ?? undefined,
    outputData: row.output_data_json ? JSON.parse(row.output_data_json) : { keep: [], send: [] },
  };
};

function operationValues(op: MintOperation): PostgresValue[] {
  const snapshot = op.state === 'init' ? undefined : op;
  return [
    op.state,
    Math.floor(op.updatedAt / 1000),
    op.error ?? null,
    normalizeUnit(op.unit),
    op.method,
    stringifyJson(op.methodData),
    serializeAmount(op.amount),
    op.quoteId,
    snapshot?.request ?? null,
    snapshot?.expiry ?? null,
    snapshot?.pubkey ?? null,
    op.terminalFailure ? stringifyJson(op.terminalFailure) : null,
    snapshot ? stringifyJson(snapshot.outputData) : null,
  ];
}

export class PostgresMintOperationRepository implements MintOperationRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async create(op: MintOperation): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      const { rowCount } = await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_mint_operations')}
          (wallet_id, id, state, updated_at, error,
           unit, method, method_data_json, amount, quote_id,
           request, expiry, pubkey, terminal_failure_json, output_data_json,
           mint_url, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
           $15, $16, $17)
        ON CONFLICT (wallet_id, id) DO NOTHING`,
        [
          this.scope.walletId,
          op.id,
          ...operationValues(op),
          normalizeMintUrl(op.mintUrl),
          Math.floor(op.createdAt / 1000),
        ],
      );
      if (!rowCount) throw new Error(`MintOperation with id ${op.id} already exists`);
    });
  }

  async update(op: MintOperation): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_mint_operations')}
        SET state = $3, updated_at = $4, error = $5,
           unit = $6, method = $7, method_data_json = $8,
           amount = $9, quote_id = $10, request = $11,
           expiry = $12, pubkey = $13, terminal_failure_json = $14,
           output_data_json = $15,
           last_observed_remote_state = NULL, last_observed_remote_state_at = NULL
        WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, op.id, ...operationValues(op)],
      );
      if (!rowCount) throw new Error(`MintOperation with id ${op.id} not found`);
    });
  }

  async getById(id: string): Promise<MintOperation | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintOperationRow>(
        `SELECT ${MINT_OPERATION_COLUMNS} FROM ${this.scope.qualify('coco_cashu_mint_operations')}
        WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
      return rows[0] ? rowToOperation(rows[0]) : null;
    });
  }

  async getByState(state: MintOperationState): Promise<MintOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintOperationRow>(
        `SELECT ${MINT_OPERATION_COLUMNS} FROM ${this.scope.qualify('coco_cashu_mint_operations')}
        WHERE wallet_id = $1 AND state = $2`,
        [this.scope.walletId, state],
      );
      return rows.map(rowToOperation);
    });
  }

  async getPending(): Promise<MintOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintOperationRow>(
        `SELECT ${MINT_OPERATION_COLUMNS} FROM ${this.scope.qualify('coco_cashu_mint_operations')}
        WHERE wallet_id = $1 AND state IN ('pending', 'executing')`,
        [this.scope.walletId],
      );
      return rows.map(rowToOperation);
    });
  }

  async getByMintUrl(mintUrl: string): Promise<MintOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintOperationRow>(
        `SELECT ${MINT_OPERATION_COLUMNS} FROM ${this.scope.qualify('coco_cashu_mint_operations')}
        WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
      return rows.map(rowToOperation);
    });
  }

  async getByQuoteId(mintUrl: string, method: string, quoteId: string): Promise<MintOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintOperationRow>(
        `SELECT ${MINT_OPERATION_COLUMNS} FROM ${this.scope.qualify('coco_cashu_mint_operations')}
        WHERE wallet_id = $1 AND mint_url = $2 AND method = $3 AND quote_id = $4
        ORDER BY created_at ASC, id ASC`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), method, quoteId],
      );
      return rows.map(rowToOperation);
    });
  }

  async delete(id: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_mint_operations')}
         WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
    });
  }
}
