import type {
  ReceiveOperation,
  ReceiveOperationRepository,
  ReceiveOperationState,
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
import { assertFieldPresent, toNumber } from './utils.ts';

interface ReceiveOperationRow {
  revision: PostgresInt | null;
  id: string;
  mint_url: string;
  unit: string | null;
  amount: string;
  state: ReceiveOperationState;
  created_at: PostgresInt;
  updated_at: PostgresInt;
  error: string | null;
  fee: string | null;
  input_proofs_json: string | null;
  output_data_json: string | null;
  source_json: string | null;
}

function parseInputProofs(inputProofsJson: string | null): ReceiveOperation['inputProofs'] {
  const proofs = inputProofsJson
    ? (JSON.parse(inputProofsJson) as ReceiveOperation['inputProofs'])
    : [];
  return proofs.map((proof) => ({
    ...proof,
    amount: deserializeAmount(proof.amount),
  }));
}

function rowToOperation(row: ReceiveOperationRow): ReceiveOperation {
  const base = {
    id: row.id,
    revision: toNumber(row.revision ?? 0, 'revision'),
    mintUrl: row.mint_url,
    unit: normalizeUnit(row.unit ?? 'sat'),
    amount: deserializeAmount(row.amount),
    inputProofs: parseInputProofs(row.input_proofs_json),
    createdAt: toNumber(row.created_at, 'created_at') * 1000,
    updatedAt: toNumber(row.updated_at, 'updated_at') * 1000,
    error: row.error ?? undefined,
    source: row.source_json ? JSON.parse(row.source_json) : undefined,
  };

  if (row.state === 'init') {
    return { ...base, state: 'init' };
  }

  const preparedData = {
    fee: deserializeAmount(assertFieldPresent(row.fee, 'fee', row.id)),
    outputData: row.output_data_json ? JSON.parse(row.output_data_json) : undefined,
  };

  switch (row.state) {
    case 'prepared':
    case 'executing':
    case 'finalized':
    case 'rolled_back':
      return { ...base, state: row.state, ...preparedData };
    default:
      throw new Error(`Unknown state: ${row.state}`);
  }
}

function operationValues(op: ReceiveOperation): PostgresValue[] {
  const prepared = op.state === 'init' ? undefined : op;
  return [
    op.state,
    Math.floor(op.updatedAt / 1000),
    op.error ?? null,
    normalizeUnit(op.unit ?? 'sat'),
    normalizeMintUrl(op.mintUrl),
    Math.floor(op.createdAt / 1000),
    serializeAmount(op.amount),
    prepared ? serializeAmount(prepared.fee) : null,
    prepared?.outputData ? stringifyJson(prepared.outputData) : null,
    stringifyJson(op.inputProofs),
    op.source ? stringifyJson(op.source) : null,
    op.revision ?? 0,
  ];
}

export class PostgresReceiveOperationRepository implements ReceiveOperationRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async create(op: ReceiveOperation): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      const { rowCount } = await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_receive_operations')}
          (wallet_id, id, state, updated_at, error,
           unit, mint_url, created_at, amount, fee,
           output_data_json, input_proofs_json, source_json, revision)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        ON CONFLICT (wallet_id, id) DO NOTHING`,
        [this.scope.walletId, op.id, ...operationValues(op)],
      );
      if (!rowCount) throw new Error(`ReceiveOperation with id ${op.id} already exists`);
    });
  }

  async update(op: ReceiveOperation): Promise<void> {
    if (!(await this.replace(op))) throw new Error(`ReceiveOperation with id ${op.id} not found`);
  }

  async transition(
    input: Parameters<ReceiveOperationRepository['transition']>[0],
  ): Promise<boolean> {
    if (input.next.id !== input.operationId) {
      throw new Error('Receive operation transition cannot change the operation id');
    }
    return this.replace({ ...input.next, revision: input.expectedRevision + 1 }, input);
  }

  private async replace(
    op: ReceiveOperation,
    expected?: { expectedState: ReceiveOperationState; expectedRevision: number },
  ): Promise<boolean> {
    return this.scope.runWrite(async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_receive_operations')}
        SET state = $3, updated_at = $4, error = $5,
           unit = $6, mint_url = $7, created_at = $8,
           amount = $9, fee = $10, output_data_json = $11,
           input_proofs_json = $12, source_json = $13, revision = $14
        WHERE wallet_id = $1 AND id = $2
          ${expected ? 'AND state = $15 AND revision = $16' : ''}`,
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

  async getById(id: string): Promise<ReceiveOperation | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<ReceiveOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_receive_operations')}
        WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
      return rows[0] ? rowToOperation(rows[0]) : null;
    });
  }

  async getByState(state: ReceiveOperationState): Promise<ReceiveOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<ReceiveOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_receive_operations')}
        WHERE wallet_id = $1 AND state = $2`,
        [this.scope.walletId, state],
      );
      return rows.map(rowToOperation);
    });
  }

  async getPending(): Promise<ReceiveOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<ReceiveOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_receive_operations')}
        WHERE wallet_id = $1 AND state = 'executing'`,
        [this.scope.walletId],
      );
      return rows.map(rowToOperation);
    });
  }

  async getByMintUrl(mintUrl: string): Promise<ReceiveOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<ReceiveOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_receive_operations')}
        WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
      return rows.map(rowToOperation);
    });
  }

  async getByPaymentRequestAttemptId(attemptId: string): Promise<ReceiveOperation | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<ReceiveOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_receive_operations')}
        WHERE wallet_id = $1 AND source_json::json ->> 'type' = 'payment-request'
          AND source_json::json ->> 'attemptId' = $2 LIMIT 1`,
        [this.scope.walletId, attemptId],
      );
      return rows[0] ? rowToOperation(rows[0]) : null;
    });
  }

  async delete(id: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_receive_operations')}
         WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
    });
  }
}
