import type {
  MintSwapIdentityKind,
  MintSwapOperation,
  MintSwapOperationRepository,
  MintSwapOperationState,
} from '@cashu/coco-core/adapter';
import {
  normalizeMintUrl,
  compareMintSwapCreated,
  compareMintSwapDue,
  deserializeMintSwapOperation,
  isMintSwapAutomaticState,
  isMintSwapTerminalState,
  MintSwapIdentityConflictError,
  parseMintSwapOperation,
  serializeMintSwapOperation,
  validateMintSwapTransition,
} from '@cashu/coco-core/adapter';
import type { PostgresTransaction, PostgresValue } from '../database.ts';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber, toOptionalNumber } from './utils.ts';

interface MintSwapOperationRow {
  id: string;
  state: MintSwapOperationState;
  revision: PostgresInt;
  next_attempt_at: PostgresInt | null;
  created_at: PostgresInt;
  updated_at: PostgresInt;
  source_quote_mint_url: string;
  source_quote_method: string;
  source_quote_id: string;
  destination_quote_mint_url: string;
  destination_quote_method: string;
  destination_quote_id: string;
  source_operation_id: string;
  destination_operation_id: string;
  record_json: string;
}

export class PostgresMintSwapOperationRepository implements MintSwapOperationRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async create(operation: MintSwapOperation): Promise<void> {
    const parsed = parseMintSwapOperation(operation);
    if (parsed.revision !== 0) throw new TypeError('Mint Swap creation requires revision zero');
    const record = serializeMintSwapOperation(parsed);
    await this.scope.runWrite(async (tx) => {
      // The wallet write lock serializes creators. Check every identity before inserting
      // so a conflict has a stable domain error and does not abort the transaction.
      const conflict = await this.findIdentityConflict(tx, parsed);
      if (conflict) throw new MintSwapIdentityConflictError(conflict);
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_mint_swap_operations')} (
           wallet_id, id, state, revision, next_attempt_at, created_at, updated_at,
           source_quote_mint_url, source_quote_method, source_quote_id,
           destination_quote_mint_url, destination_quote_method, destination_quote_id,
           source_operation_id, destination_operation_id, record_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          this.scope.walletId,
          parsed.id,
          parsed.state,
          parsed.revision,
          parsed.retry.nextAttemptAt,
          parsed.createdAt,
          parsed.updatedAt,
          parsed.sourceQuote.mintUrl,
          parsed.sourceQuote.method,
          parsed.sourceQuote.quoteId,
          parsed.destinationQuote.mintUrl,
          parsed.destinationQuote.method,
          parsed.destinationQuote.quoteId,
          parsed.sourceOperationId,
          parsed.destinationOperationId,
          record,
        ],
      );
    });
  }

  async getById(id: string): Promise<MintSwapOperation | null> {
    return this.scope.runRead(async (tx) => this.find(tx, 'id = $2', [id]));
  }

  async getByChild(kind: 'mint' | 'melt', operationId: string): Promise<MintSwapOperation | null> {
    const column = kind === 'mint' ? 'destination_operation_id' : 'source_operation_id';
    return this.scope.runRead(async (tx) => this.find(tx, `${column} = $2`, [operationId]));
  }

  async getByQuote(
    kind: 'mint' | 'melt',
    quote: Parameters<MintSwapOperationRepository['getByQuote']>[1],
  ): Promise<MintSwapOperation | null> {
    const prefix = kind === 'mint' ? 'destination_quote' : 'source_quote';
    return this.scope.runRead(async (tx) =>
      this.find(tx, `${prefix}_mint_url = $2 AND ${prefix}_method = $3 AND ${prefix}_id = $4`, [
        normalizeMintUrl(quote.mintUrl),
        quote.method,
        quote.quoteId,
      ]),
    );
  }

  async transition(
    command: Parameters<MintSwapOperationRepository['transition']>[0],
  ): Promise<boolean> {
    return this.scope.runWrite(async (tx) => {
      const current = await this.find(tx, 'id = $2', [command.operationId]);
      if (
        !current ||
        current.state !== command.expectedState ||
        current.revision !== command.expectedRevision
      ) {
        return false;
      }
      const next = parseMintSwapOperation({
        ...command.next,
        revision: command.expectedRevision + 1,
      });
      validateMintSwapTransition(current, next);
      const { rowCount } = await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_mint_swap_operations')}
         SET state = $5, revision = $6, next_attempt_at = $7, updated_at = $8, record_json = $9
         WHERE wallet_id = $1 AND id = $2 AND state = $3 AND revision = $4`,
        [
          this.scope.walletId,
          command.operationId,
          command.expectedState,
          command.expectedRevision,
          next.state,
          next.revision,
          next.retry.nextAttemptAt,
          next.updatedAt,
          serializeMintSwapOperation(next),
        ],
      );
      return rowCount === 1;
    });
  }

  async listActive(): Promise<MintSwapOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintSwapOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_mint_swap_operations')}
         WHERE wallet_id = $1 AND state NOT IN ('completed', 'cancelled', 'failed')`,
        [this.scope.walletId],
      );
      return rows.map(fromRow).filter(isActive).sort(compareMintSwapCreated);
    });
  }

  async listDue(now: number, limit: number): Promise<MintSwapOperation[]> {
    assertDueArguments(now, limit);
    if (limit === 0) return [];
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintSwapOperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_mint_swap_operations')}
         WHERE wallet_id = $1
           AND state IN ('preparing', 'source_pending', 'destination_funded', 'destination_pending')
           AND next_attempt_at IS NOT NULL AND next_attempt_at <= $2`,
        [this.scope.walletId, now],
      );
      // Apply the limit after the portable ID tie-break, independent of database collation.
      return rows
        .map(fromRow)
        .filter((operation) => isDue(operation, now))
        .sort(compareMintSwapDue)
        .slice(0, limit);
    });
  }

  private async find(
    tx: PostgresTransaction,
    predicate: string,
    values: PostgresValue[],
  ): Promise<MintSwapOperation | null> {
    const { rows } = await tx.query<MintSwapOperationRow>(
      `SELECT * FROM ${this.scope.qualify('coco_cashu_mint_swap_operations')}
       WHERE wallet_id = $1 AND ${predicate}`,
      [this.scope.walletId, ...values],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }

  private async findIdentityConflict(
    tx: PostgresTransaction,
    operation: MintSwapOperation,
  ): Promise<MintSwapIdentityKind | null> {
    const table = this.scope.qualify('coco_cashu_mint_swap_operations');
    const { rows } = await tx.query<{ kind: MintSwapIdentityKind }>(
      `SELECT 'parent' AS kind FROM ${table} WHERE wallet_id = $1 AND id = $2
       UNION ALL
       SELECT 'source_quote' FROM ${table} WHERE wallet_id = $1
         AND source_quote_mint_url = $3 AND source_quote_method = $4 AND source_quote_id = $5
       UNION ALL
       SELECT 'destination_quote' FROM ${table} WHERE wallet_id = $1
         AND destination_quote_mint_url = $6 AND destination_quote_method = $7 AND destination_quote_id = $8
       UNION ALL
       SELECT 'source_child' FROM ${table} WHERE wallet_id = $1 AND source_operation_id = $9
       UNION ALL
       SELECT 'destination_child' FROM ${table} WHERE wallet_id = $1 AND destination_operation_id = $10`,
      [
        this.scope.walletId,
        operation.id,
        operation.sourceQuote.mintUrl,
        operation.sourceQuote.method,
        operation.sourceQuote.quoteId,
        operation.destinationQuote.mintUrl,
        operation.destinationQuote.method,
        operation.destinationQuote.quoteId,
        operation.sourceOperationId,
        operation.destinationOperationId,
      ],
    );
    const priority: MintSwapIdentityKind[] = [
      'parent',
      'source_quote',
      'destination_quote',
      'source_child',
      'destination_child',
    ];
    return priority.find((kind) => rows.some((row) => row.kind === kind)) ?? null;
  }
}

function fromRow(row: MintSwapOperationRow): MintSwapOperation {
  const operation = deserializeMintSwapOperation(row.record_json);
  if (
    operation.id !== row.id ||
    operation.state !== row.state ||
    operation.revision !== toNumber(row.revision, 'revision') ||
    operation.retry.nextAttemptAt !==
      (toOptionalNumber(row.next_attempt_at, 'next_attempt_at') ?? null) ||
    operation.createdAt !== toNumber(row.created_at, 'created_at') ||
    operation.updatedAt !== toNumber(row.updated_at, 'updated_at') ||
    operation.sourceQuote.mintUrl !== row.source_quote_mint_url ||
    operation.sourceQuote.method !== row.source_quote_method ||
    operation.sourceQuote.quoteId !== row.source_quote_id ||
    operation.destinationQuote.mintUrl !== row.destination_quote_mint_url ||
    operation.destinationQuote.method !== row.destination_quote_method ||
    operation.destinationQuote.quoteId !== row.destination_quote_id ||
    operation.sourceOperationId !== row.source_operation_id ||
    operation.destinationOperationId !== row.destination_operation_id
  ) {
    throw new TypeError('Stored Mint Swap projections do not match the operation record');
  }
  return operation;
}

function assertDueArguments(now: number, limit: number): void {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(limit) || limit < 0) {
    throw new TypeError('Mint Swap due scan requires nonnegative safe integer time and limit');
  }
}

function isActive(operation: MintSwapOperation): boolean {
  return !isMintSwapTerminalState(operation.state);
}

function isDue(operation: MintSwapOperation, now: number): boolean {
  return (
    isMintSwapAutomaticState(operation.state) &&
    operation.retry.nextAttemptAt !== null &&
    operation.retry.nextAttemptAt <= now
  );
}
