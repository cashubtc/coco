import type {
  MeltOperation,
  MeltOperationRepository,
  MeltOperationState,
  MeltMethodInputData,
} from '@cashu/coco-core/adapter';
import {
  deserializeAmount,
  normalizeMeltMethodData,
  normalizeMintUrl,
  normalizeUnit,
  serializeAmount,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresTransaction, PostgresValue } from '../database.ts';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { assertFieldPresent, toNumber } from './utils.ts';

interface MeltOperationRow {
  id: string;
  mint_url: string;
  state: MeltOperationState;
  created_at: PostgresInt;
  updated_at: PostgresInt;
  error: string | null;
  method: MeltOperation['method'];
  method_data_json: string;
  quote_id: string | null;
  unit: string | null;
  amount: string | null;
  fee_reserve: string | null;
  swap_fee: string | null;
  needs_swap: boolean | null;
  input_amount: string | null;
  input_proof_secrets_json: string | null;
  change_output_data_json: string | null;
  swap_output_data_json: string | null;
  change_amount: string | null;
  effective_fee: string | null;
  finalized_data_json: string | null;
}

const preparedStates: MeltOperationState[] = [
  'prepared',
  'executing',
  'pending',
  'finalized',
  'rolling_back',
  'rolled_back',
];

const isPreparedState = (state: MeltOperationState) => preparedStates.includes(state);

const parseMethodData = (row: MeltOperationRow): MeltOperation['methodData'] =>
  normalizeMeltMethodData(JSON.parse(row.method_data_json) as MeltMethodInputData);

const rowToOperation = (row: MeltOperationRow): MeltOperation => {
  const base = {
    id: row.id,
    mintUrl: row.mint_url,
    method: row.method,
    methodData: parseMethodData(row),
    unit: normalizeUnit(row.unit ?? 'sat'),
    createdAt: toNumber(row.created_at, 'created_at') * 1000,
    updatedAt: toNumber(row.updated_at, 'updated_at') * 1000,
    error: row.error ?? undefined,
  };

  if (!isPreparedState(row.state)) {
    return {
      ...base,
      state: 'init',
      ...(row.quote_id ? { quoteId: row.quote_id } : {}),
    };
  }

  const preparedData = {
    quoteId: row.quote_id ?? '',
    amount: deserializeAmount(assertFieldPresent(row.amount, 'amount', row.id)),
    fee_reserve: deserializeAmount(assertFieldPresent(row.fee_reserve, 'fee_reserve', row.id)),
    swap_fee: deserializeAmount(assertFieldPresent(row.swap_fee, 'swap_fee', row.id)),
    needsSwap: row.needs_swap ?? false,
    inputAmount: deserializeAmount(assertFieldPresent(row.input_amount, 'inputAmount', row.id)),
    inputProofSecrets: row.input_proof_secrets_json ? JSON.parse(row.input_proof_secrets_json) : [],
    changeOutputData: row.change_output_data_json
      ? JSON.parse(row.change_output_data_json)
      : { keep: [], send: [] },
    swapOutputData: row.swap_output_data_json ? JSON.parse(row.swap_output_data_json) : undefined,
  };

  const operation = {
    ...base,
    state: row.state,
    ...preparedData,
  };

  if (row.state === 'finalized') {
    return {
      ...operation,
      changeAmount: row.change_amount !== null ? deserializeAmount(row.change_amount) : undefined,
      effectiveFee: row.effective_fee !== null ? deserializeAmount(row.effective_fee) : undefined,
      finalizedData: row.finalized_data_json ? JSON.parse(row.finalized_data_json) : undefined,
    } as MeltOperation;
  }

  return operation as MeltOperation;
};

function operationValues(op: MeltOperation): PostgresValue[] {
  const prepared = op.state === 'init' ? undefined : op;
  const finalized = op.state === 'finalized' ? op : undefined;
  return [
    op.state,
    Math.floor(op.updatedAt / 1000),
    op.error ?? null,
    normalizeUnit(op.unit ?? 'sat'),
    op.method,
    stringifyJson(op.methodData),
    op.quoteId ?? null,
    prepared ? serializeAmount(prepared.amount) : null,
    prepared ? serializeAmount(prepared.fee_reserve) : null,
    prepared ? serializeAmount(prepared.swap_fee) : null,
    prepared?.needsSwap ?? null,
    prepared ? serializeAmount(prepared.inputAmount) : null,
    prepared ? stringifyJson(prepared.inputProofSecrets) : null,
    prepared ? stringifyJson(prepared.changeOutputData) : null,
    prepared?.swapOutputData ? stringifyJson(prepared.swapOutputData) : null,
    finalized?.changeAmount !== undefined ? serializeAmount(finalized.changeAmount) : null,
    finalized?.effectiveFee !== undefined ? serializeAmount(finalized.effectiveFee) : null,
    finalized?.finalizedData !== undefined ? stringifyJson(finalized.finalizedData) : null,
  ];
}

export class PostgresMeltOperationRepository implements MeltOperationRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  // The wallet write lock covers both the identity check and the following mutation.
  private async checkWrite(
    tx: PostgresTransaction,
    op: MeltOperation,
    action: 'create' | 'update',
  ): Promise<void> {
    if (op.state === 'failed') throw new Error('Cannot persist failed melt operation');
    const { rows } = await tx.query<{ id: string }>(
      `SELECT id FROM ${this.scope.qualify('coco_cashu_melt_operations')}
      WHERE wallet_id = $1 AND (id = $2 OR (mint_url = $3 AND quote_id = $4))`,
      [this.scope.walletId, op.id, normalizeMintUrl(op.mintUrl), op.quoteId ?? null],
    );
    const exists = rows.some((row) => row.id === op.id);
    if (action === 'create' && exists)
      throw new Error(`MeltOperation with id ${op.id} already exists`);
    if (action === 'update' && !exists) throw new Error(`MeltOperation with id ${op.id} not found`);
    if (rows.some((row) => row.id !== op.id)) {
      throw new Error(
        `MeltOperation already exists for mint ${op.mintUrl} and quote ${op.quoteId}`,
      );
    }
  }

  async create(op: MeltOperation): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await this.checkWrite(tx, op, 'create');
      const { rowCount } = await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_melt_operations')}
          (wallet_id, id, state, updated_at, error,
           unit, method, method_data_json, quote_id, amount,
           fee_reserve, swap_fee, needs_swap, input_amount, input_proof_secrets_json,
           change_output_data_json, swap_output_data_json, change_amount, effective_fee, finalized_data_json,
           mint_url, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
           $15, $16, $17, $18, $19, $20, $21, $22)
        ON CONFLICT (wallet_id, id) DO NOTHING`,
        [
          this.scope.walletId,
          op.id,
          ...operationValues(op),
          normalizeMintUrl(op.mintUrl),
          Math.floor(op.createdAt / 1000),
        ],
      );
      if (!rowCount) throw new Error(`MeltOperation with id ${op.id} already exists`);
    });
  }

  async update(op: MeltOperation): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await this.checkWrite(tx, op, 'update');
      const { rowCount } = await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_melt_operations')}
        SET state = $3, updated_at = $4, error = $5,
           unit = $6, method = $7, method_data_json = $8,
           quote_id = $9, amount = $10, fee_reserve = $11,
           swap_fee = $12, needs_swap = $13, input_amount = $14,
           input_proof_secrets_json = $15, change_output_data_json = $16, swap_output_data_json = $17,
           change_amount = $18, effective_fee = $19, finalized_data_json = $20
        WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, op.id, ...operationValues(op)],
      );
      if (!rowCount) throw new Error(`MeltOperation with id ${op.id} not found`);
    });
  }

  async getById(id: string): Promise<MeltOperation | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MeltOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_melt_operations')}
        WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
      return rows[0] ? rowToOperation(rows[0]) : null;
    });
  }

  async getByState(state: MeltOperationState): Promise<MeltOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MeltOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_melt_operations')}
        WHERE wallet_id = $1 AND state = $2`,
        [this.scope.walletId, state],
      );
      return rows.map(rowToOperation);
    });
  }

  async getPending(): Promise<MeltOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MeltOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_melt_operations')}
        WHERE wallet_id = $1 AND state IN ('executing', 'pending')`,
        [this.scope.walletId],
      );
      return rows.map(rowToOperation);
    });
  }

  async getByMintUrl(mintUrl: string): Promise<MeltOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MeltOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_melt_operations')}
        WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
      return rows.map(rowToOperation);
    });
  }

  async getByQuoteId(mintUrl: string, quoteId: string): Promise<MeltOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MeltOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_melt_operations')}
        WHERE wallet_id = $1 AND mint_url = $2 AND quote_id = $3`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), quoteId],
      );
      return rows.map(rowToOperation);
    });
  }

  async delete(id: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_melt_operations')}
         WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
    });
  }
}
