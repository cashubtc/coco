import type {
  BatchMintMember,
  BatchMintOperation,
  BatchMintOperationFailure,
  BatchMintOperationRepository,
  BatchMintOperationState,
  QuoteIdentity,
} from '@cashu/coco-core/adapter';
import {
  assertBatchMintOperation,
  assertBatchMintUpdate,
  deserializeAmount,
  normalizeMintUrl,
  serializeAmount,
} from '@cashu/coco-core/adapter';
import type { PostgresTransaction, PostgresValue } from '../database.ts';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber } from './utils.ts';

interface BatchMintOperationRow {
  id: string;
  mint_url: string;
  method: BatchMintOperation['method'];
  unit: string;
  state: BatchMintOperationState;
  created_at: PostgresInt;
  updated_at: PostgresInt;
  error: string | null;
  terminal_failure_json: string | null;
  output_data_json: string;
}

interface BatchMintMemberRow {
  operation_id: string;
  ordinal: PostgresInt;
  quote_id: string;
  amount: string;
  request: string;
  pubkey: string | null;
}

/** JavaScript ordering keeps lists identical across PostgreSQL collations and other adapters. */
function compareCreated(a: BatchMintOperation, b: BatchMintOperation): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export class PostgresBatchMintOperationRepository implements BatchMintOperationRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async create(operation: BatchMintOperation): Promise<void> {
    assertBatchMintOperation(operation);
    const mintUrl = normalizeMintUrl(operation.mintUrl);
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_batch_mint_operations')} (
          wallet_id, id, mint_url, method, unit, state, created_at, updated_at, error,
          terminal_failure_json, output_data_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          this.scope.walletId,
          operation.id,
          mintUrl,
          operation.method,
          operation.unit,
          operation.state,
          operation.createdAt,
          operation.updatedAt,
          operation.error ?? null,
          failureJson(operation),
          JSON.stringify(operation.outputData),
        ],
      );
      for (const member of operation.members) {
        await tx.query(
          `INSERT INTO ${this.scope.qualify('coco_cashu_batch_mint_members')}
             (wallet_id, operation_id, ordinal, mint_url, quote_id, amount, request, pubkey)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            this.scope.walletId,
            operation.id,
            member.ordinal,
            mintUrl,
            member.quoteId,
            serializeAmount(member.amount),
            member.request,
            member.pubkey,
          ],
        );
      }
    });
  }

  async update(operation: BatchMintOperation): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      const [current] = await this.select(tx, 'id = $2', [operation.id]);
      if (!current) throw new Error(`Batch Mint Operation ${operation.id} not found`);
      assertBatchMintUpdate(current, operation);
      const { rowCount } = await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_batch_mint_operations')}
         SET state = $3, updated_at = $4, error = $5, terminal_failure_json = $6
         WHERE wallet_id = $1 AND id = $2 AND state = $7`,
        [
          this.scope.walletId,
          operation.id,
          operation.state,
          operation.updatedAt,
          operation.error ?? null,
          failureJson(operation),
          current.state,
        ],
      );
      if (!rowCount) throw new Error(`Batch Mint Operation ${operation.id} changed during update`);
    });
  }

  async getById(id: string): Promise<BatchMintOperation | null> {
    return this.scope.runRead(async (tx) => {
      const [operation] = await this.select(tx, 'id = $2', [id]);
      return operation ?? null;
    });
  }

  async listByState(state: BatchMintOperationState): Promise<BatchMintOperation[]> {
    return this.scope.runRead(async (tx) => this.select(tx, 'state = $2', [state]));
  }

  async listInFlight(): Promise<BatchMintOperation[]> {
    return this.listByState('executing');
  }

  async listByQuote(quote: QuoteIdentity): Promise<BatchMintOperation[]> {
    return this.scope.runRead(async (tx) =>
      this.select(
        tx,
        `id IN (SELECT operation_id FROM ${this.scope.qualify('coco_cashu_batch_mint_members')}
        WHERE wallet_id = $1 AND mint_url = $2 AND quote_id = $3)`,
        [normalizeMintUrl(quote.mintUrl), quote.quoteId],
      ),
    );
  }

  // Both queries share a snapshot. Match the batch first, then hydrate all its members
  // even when a quote filter matched only one of them.
  private async select(
    tx: PostgresTransaction,
    where: string,
    values: PostgresValue[],
  ): Promise<BatchMintOperation[]> {
    const operations = `${this.scope.qualify('coco_cashu_batch_mint_operations')}
        WHERE wallet_id = $1 AND ${where}`;
    const params = [this.scope.walletId, ...values];
    const { rows } = await tx.query<BatchMintOperationRow>(`SELECT * FROM ${operations}`, params);
    if (rows.length === 0) return [];
    const { rows: members } = await tx.query<BatchMintMemberRow>(
      `SELECT operation_id, ordinal, quote_id, amount, request, pubkey
         FROM ${this.scope.qualify('coco_cashu_batch_mint_members')}
         WHERE wallet_id = $1 AND operation_id IN (SELECT id FROM ${operations})
         ORDER BY operation_id, ordinal ASC`,
      params,
    );
    const byOperation = new Map<string, BatchMintMember[]>();
    for (const row of members) {
      const list = byOperation.get(row.operation_id) ?? [];
      list.push({
        ordinal: toNumber(row.ordinal, 'ordinal'),
        quoteId: row.quote_id,
        amount: deserializeAmount(row.amount),
        request: row.request,
        pubkey: row.pubkey,
      });
      byOperation.set(row.operation_id, list);
    }
    return rows.map((row) => fromRow(row, byOperation.get(row.id) ?? [])).sort(compareCreated);
  }
}

function failureJson(operation: BatchMintOperation): string | null {
  return operation.state === 'failed' ? JSON.stringify(operation.terminalFailure) : null;
}

function fromRow(row: BatchMintOperationRow, members: BatchMintMember[]): BatchMintOperation {
  const base = {
    id: row.id,
    mintUrl: row.mint_url,
    method: row.method,
    unit: row.unit,
    members,
    outputData: JSON.parse(row.output_data_json),
    createdAt: toNumber(row.created_at, 'created_at'),
    updatedAt: toNumber(row.updated_at, 'updated_at'),
    ...(row.error !== null ? { error: row.error } : {}),
  };
  if (row.state === 'failed') {
    if (!row.terminal_failure_json)
      throw new Error(`Failed Batch Mint Operation ${row.id} has no terminal failure`);
    return {
      ...base,
      state: 'failed',
      terminalFailure: JSON.parse(row.terminal_failure_json) as BatchMintOperationFailure,
    };
  }
  return { ...base, state: row.state };
}
