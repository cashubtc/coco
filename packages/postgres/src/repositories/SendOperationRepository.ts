import type {
  SendOperation,
  SendOperationRepository,
  SendOperationState,
  SendMethod,
} from '@cashu/coco-core/adapter';
import {
  deserializeAmount,
  deserializeToken,
  normalizeMintUrl,
  normalizeUnit,
  serializeAmount,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresValue } from '../database.ts';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { assertFieldPresent, toNumber } from './utils.ts';

interface SendOperationRow {
  id: string;
  mint_url: string;
  amount: string;
  unit: string | null;
  state: SendOperationState;
  created_at: PostgresInt;
  updated_at: PostgresInt;
  revision: PostgresInt | null;
  error: string | null;
  execution_memo: string | null;
  reclaim_data_json: string | null;
  method: string;
  method_data_json: string;
  needs_swap: boolean | null;
  fee: string | null;
  input_amount: string | null;
  input_proof_secrets_json: string | null;
  output_data_json: string | null;
  token_json: string | null;
}

function rowToOperation(row: SendOperationRow): SendOperation {
  const base = {
    id: row.id,
    mintUrl: row.mint_url,
    amount: deserializeAmount(row.amount),
    unit: normalizeUnit(row.unit ?? 'sat'),
    createdAt: toNumber(row.created_at, 'created_at') * 1000,
    updatedAt: toNumber(row.updated_at, 'updated_at') * 1000,
    revision: toNumber(row.revision ?? 0, 'revision'),
    error: row.error ?? undefined,
    executionMemo: row.execution_memo ?? undefined,
    reclaimData: row.reclaim_data_json ? JSON.parse(row.reclaim_data_json) : undefined,
    method: row.method as SendMethod,
    methodData: JSON.parse(row.method_data_json),
  };

  if (row.state === 'init') {
    return { ...base, state: 'init' };
  }

  // All other states have PreparedData
  const preparedData = {
    needsSwap: row.needs_swap ?? false,
    fee: deserializeAmount(assertFieldPresent(row.fee, 'fee', row.id)),
    inputAmount: deserializeAmount(assertFieldPresent(row.input_amount, 'inputAmount', row.id)),
    inputProofSecrets: row.input_proof_secrets_json ? JSON.parse(row.input_proof_secrets_json) : [],
    outputData: row.output_data_json ? JSON.parse(row.output_data_json) : undefined,
  };

  switch (row.state) {
    case 'prepared':
    case 'executing':
      return { ...base, state: row.state, ...preparedData };
    case 'pending':
    case 'finalized':
    case 'rolling_back':
    case 'rolled_back':
      return {
        ...base,
        state: row.state,
        ...preparedData,
        token: row.token_json ? deserializeToken(JSON.parse(row.token_json)) : undefined,
      };
    default:
      throw new Error(`Unknown state: ${row.state}`);
  }
}

function operationValues(op: SendOperation): PostgresValue[] {
  const prepared = op.state === 'init' ? undefined : op;
  return [
    op.state,
    Math.floor(op.updatedAt / 1000),
    op.error ?? null,
    normalizeUnit(op.unit ?? 'sat'),
    op.executionMemo ?? null,
    prepared?.needsSwap ?? null,
    prepared ? serializeAmount(prepared.inputAmount) : null,
    prepared ? stringifyJson(prepared.inputProofSecrets) : null,
    prepared ? serializeAmount(prepared.fee) : null,
    prepared?.outputData ? stringifyJson(prepared.outputData) : null,
    'token' in op && op.token ? stringifyJson(op.token) : null,
    op.reclaimData ? stringifyJson(op.reclaimData) : null,
    op.revision ?? 0,
  ];
}

export class PostgresSendOperationRepository implements SendOperationRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async create(op: SendOperation): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      const { rowCount } = await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_send_operations')}
          (wallet_id, id, state, updated_at, error,
           unit, execution_memo, needs_swap, input_amount, input_proof_secrets_json,
           fee, output_data_json, token_json, reclaim_data_json, revision,
           mint_url, created_at, amount, method, method_data_json)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
           $15, $16, $17, $18, $19, $20)
        ON CONFLICT (wallet_id, id) DO NOTHING`,
        [
          this.scope.walletId,
          op.id,
          ...operationValues(op),
          normalizeMintUrl(op.mintUrl),
          Math.floor(op.createdAt / 1000),
          serializeAmount(op.amount),
          op.method,
          stringifyJson(op.methodData),
        ],
      );
      if (!rowCount) throw new Error(`SendOperation with id ${op.id} already exists`);
    });
  }

  async update(op: SendOperation): Promise<void> {
    if (!(await this.replace(op))) throw new Error(`SendOperation with id ${op.id} not found`);
  }

  async transition(input: Parameters<SendOperationRepository['transition']>[0]): Promise<boolean> {
    if (input.next.id !== input.operationId) {
      throw new Error('Send operation transition cannot change the operation id');
    }
    return this.replace({ ...input.next, revision: input.expectedRevision + 1 }, input);
  }

  private async replace(
    op: SendOperation,
    expected?: { expectedState: SendOperationState; expectedRevision: number },
  ): Promise<boolean> {
    return this.scope.runWrite(async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_send_operations')}
        SET state = $3, updated_at = $4, error = $5,
           unit = $6, execution_memo = $7, needs_swap = $8,
           input_amount = $9, input_proof_secrets_json = $10, fee = $11,
           output_data_json = $12, token_json = $13, reclaim_data_json = $14,
           revision = $15
        WHERE wallet_id = $1 AND id = $2
          ${expected ? 'AND state = $16 AND revision = $17' : ''}`,
        [
          this.scope.walletId,
          op.id,
          ...operationValues(op),
          ...(expected ? [expected.expectedState, expected.expectedRevision] : []),
        ],
      );
      return rowCount === 1;
    });
  }

  async getById(id: string): Promise<SendOperation | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<SendOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_send_operations')}
        WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
      return rows[0] ? rowToOperation(rows[0]) : null;
    });
  }

  async getByState(state: SendOperationState): Promise<SendOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<SendOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_send_operations')}
        WHERE wallet_id = $1 AND state = $2`,
        [this.scope.walletId, state],
      );
      return rows.map(rowToOperation);
    });
  }

  async getPending(): Promise<SendOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<SendOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_send_operations')}
        WHERE wallet_id = $1 AND state IN ('executing', 'pending', 'rolling_back')`,
        [this.scope.walletId],
      );
      return rows.map(rowToOperation);
    });
  }

  async getByMintUrl(mintUrl: string): Promise<SendOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<SendOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_send_operations')}
        WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
      return rows.map(rowToOperation);
    });
  }

  async delete(id: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_send_operations')}
         WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
    });
  }
}
