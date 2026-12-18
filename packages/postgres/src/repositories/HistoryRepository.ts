import type { Token } from '@cashu/cashu-ts';
import type {
  HistoryEntry,
  HistoryRepository,
  HistoryType,
  LegacyHistoryEntry,
  LegacyHistoryRowInput,
} from '@cashu/coco-core/adapter';
import {
  deserializeAmount,
  deserializeToken,
  normalizeMintUrl,
  operationHistoryId,
  parseHistoryEntryId,
  projectLegacyHistoryRow,
  serializeAmount,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresValue } from '../database.ts';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber } from './utils.ts';

type HistoryProjectionRow = {
  source: 'operation' | 'legacy';
  id: string;
  legacy_history_id: string | null;
  type: HistoryType;
  mint_url: string;
  unit: string | null;
  amount: string;
  created_at: PostgresInt;
  updated_at: PostgresInt;
  state: string;
  quote_id: string | null;
  payment_request: string | null;
  token_json: string | null;
  input_proofs_json: string | null;
  metadata: string | null;
  operation_id: string | null;
  remote_state: string | null;
  error: string | null;
  batch_mint_operation_id: string | null;
};

function parseToken(tokenJson: string | null): Token | undefined {
  return tokenJson ? deserializeToken(JSON.parse(tokenJson)) : undefined;
}

function parseMetadata(metadata: string | null): Record<string, string> | undefined {
  return metadata ? JSON.parse(metadata) : undefined;
}

function parseReceiveSourceMetadata(sourceJson: string | null): Record<string, string> | undefined {
  if (!sourceJson) return undefined;

  const source = JSON.parse(sourceJson) as Record<string, unknown>;
  if (
    source.type !== 'payment-request' ||
    typeof source.requestOperationId !== 'string' ||
    typeof source.attemptId !== 'string' ||
    typeof source.transport !== 'string'
  ) {
    return undefined;
  }

  return {
    source: 'payment-request',
    requestOperationId: source.requestOperationId,
    attemptId: source.attemptId,
    ...(typeof source.requestId === 'string' ? { requestId: source.requestId } : {}),
    transport: source.transport,
    ...(typeof source.transportMessageId === 'string'
      ? { transportMessageId: source.transportMessageId }
      : {}),
    ...(typeof source.senderPubkey === 'string' ? { senderPubkey: source.senderPubkey } : {}),
    ...(typeof source.memo === 'string' ? { memo: source.memo } : {}),
  };
}

type LegacyHistoryInput = Omit<LegacyHistoryRowInput, 'legacyHistoryId'> & {
  legacyHistoryId?: string | number;
};

function legacyValues(entry: LegacyHistoryInput): PostgresValue[] {
  return [
    normalizeMintUrl(entry.mintUrl),
    entry.type,
    entry.unit,
    serializeAmount(entry.amount),
    entry.createdAt,
    entry.quoteId ?? null,
    entry.state ?? null,
    entry.paymentRequest ?? null,
    entry.token ? stringifyJson(entry.token) : null,
    entry.metadata ? stringifyJson(entry.metadata) : null,
    entry.operationId ?? null,
  ];
}

export class PostgresHistoryRepository implements HistoryRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async getPaginatedHistoryEntries(limit: number, offset: number): Promise<HistoryEntry[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<HistoryProjectionRow>(
        `${this.projectionSelect()}
         ORDER BY created_at DESC, id DESC
         LIMIT $2 OFFSET $3`,
        [this.scope.walletId, limit, offset],
      );
      return rows.map(rowToEntry);
    });
  }

  async getHistoryEntryById(id: string): Promise<HistoryEntry | null> {
    const parsed = parseHistoryEntryId(id);
    if (!parsed) return null;

    let predicate: string;
    let values: string[];
    if (parsed.source === 'legacy') {
      predicate = "source = 'legacy' AND legacy_history_id = $2";
      values = [parsed.legacyHistoryId];
    } else if (parsed.source === 'batch-mint') {
      predicate = "source = 'operation' AND batch_mint_operation_id = $2 AND id = $3";
      values = [parsed.operationId, id];
    } else {
      predicate =
        "source = 'operation' AND type = $2 AND operation_id = $3 AND batch_mint_operation_id IS NULL";
      values = [parsed.type, parsed.operationId];
    }

    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<HistoryProjectionRow>(
        `${this.projectionSelect()} AND ${predicate} LIMIT 1`,
        [this.scope.walletId, ...values],
      );
      return rows[0] ? rowToEntry(rows[0]) : null;
    });
  }

  /** Import a legacy entry, retaining its original ID when supplied. */
  async addLegacyHistoryEntry(entry: LegacyHistoryInput): Promise<LegacyHistoryEntry> {
    return this.scope.runWrite(async (tx) => {
      const values = [this.scope.walletId, ...legacyValues(entry)];
      if (entry.legacyHistoryId !== undefined) values.push(String(entry.legacyHistoryId));
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO ${this.scope.qualify('coco_cashu_history')}
           (wallet_id, mint_url, type, unit, amount, created_at, quote_id, state, payment_request,
            token_json, metadata, operation_id, id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                 ${entry.legacyHistoryId === undefined ? 'DEFAULT' : '$13'})
         RETURNING id`,
        values,
      );
      if (!rows[0]) throw new Error('Legacy history insert returned no ID');
      return projectLegacyHistoryRow({
        ...entry,
        mintUrl: normalizeMintUrl(entry.mintUrl),
        legacyHistoryId: rows[0].id,
      });
    });
  }

  /** Replace the legacy row identified by its unprefixed storage ID. */
  async updateLegacyHistoryEntry(entry: LegacyHistoryRowInput): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_history')}
         SET mint_url = $2, type = $3, unit = $4, amount = $5, created_at = $6, quote_id = $7,
             state = $8, payment_request = $9, token_json = $10, metadata = $11, operation_id = $12
         WHERE wallet_id = $1 AND id = $13`,
        [this.scope.walletId, ...legacyValues(entry), String(entry.legacyHistoryId)],
      );
    });
  }

  /** Remove a legacy row by its unprefixed storage ID. */
  async deleteLegacyHistoryEntry(legacyHistoryId: string | number): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_history')} WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, String(legacyHistoryId)],
      );
    });
  }

  private projectionSelect(): string {
    // Ordinary operation timestamps are seconds. Batch and legacy timestamps are already ms.
    return `
      SELECT *
      FROM (
        SELECT
          wallet_id, 'operation' AS source,
          'send:' || id AS id,
          NULL AS legacy_history_id,
          'send' AS type,
          mint_url,
          COALESCE(unit, 'sat') AS unit,
          amount,
          created_at * 1000 AS created_at,
          updated_at * 1000 AS updated_at,
          state,
          NULL AS quote_id,
          NULL AS payment_request,
          token_json,
          NULL AS input_proofs_json,
          NULL AS metadata,
          id AS operation_id,
          NULL AS remote_state,
          error,
          NULL AS batch_mint_operation_id
        FROM ${this.scope.qualify('coco_cashu_send_operations')}
        WHERE wallet_id = $1 AND state != 'init'

        UNION ALL

        SELECT
          wallet_id, 'operation' AS source,
          'melt:' || id AS id,
          NULL AS legacy_history_id,
          'melt' AS type,
          mint_url,
          COALESCE(unit, 'sat') AS unit,
          amount,
          created_at * 1000 AS created_at,
          updated_at * 1000 AS updated_at,
          state,
          quote_id,
          NULL AS payment_request,
          NULL AS token_json,
          NULL AS input_proofs_json,
          NULL AS metadata,
          id AS operation_id,
          NULL AS remote_state,
          error,
          NULL AS batch_mint_operation_id
        FROM ${this.scope.qualify('coco_cashu_melt_operations')}
        WHERE wallet_id = $1 AND state IN ('prepared', 'executing', 'pending', 'finalized', 'rolling_back', 'rolled_back')

        UNION ALL

        SELECT
          op.wallet_id, 'operation' AS source,
          'mint:' || op.id AS id,
          NULL AS legacy_history_id,
          'mint' AS type,
          op.mint_url,
          op.unit,
          op.amount,
          op.created_at * 1000 AS created_at,
          op.updated_at * 1000 AS updated_at,
          op.state,
          op.quote_id,
          op.request AS payment_request,
          NULL AS token_json,
          NULL AS input_proofs_json,
          NULL AS metadata,
          op.id AS operation_id,
          q.state AS remote_state,
          op.error,
          NULL AS batch_mint_operation_id
        FROM ${this.scope.qualify('coco_cashu_mint_operations')} op
        LEFT JOIN ${this.scope.qualify('coco_cashu_canonical_mint_quotes')} q
          ON q.wallet_id = $1
         AND q.mint_url = op.mint_url
         AND q.method = op.method
         AND q.quote_id = op.quote_id
        WHERE op.wallet_id = $1 AND op.state != 'init'

        UNION ALL

        SELECT
          op.wallet_id, 'operation' AS source,
          'batch-mint:' || op.id || ':' || m.ordinal AS id,
          NULL AS legacy_history_id,
          'mint' AS type,
          op.mint_url,
          op.unit,
          m.amount,
          op.created_at AS created_at,
          op.updated_at AS updated_at,
          op.state,
          m.quote_id,
          m.request AS payment_request,
          NULL AS token_json,
          NULL AS input_proofs_json,
          NULL AS metadata,
          op.id AS operation_id,
          q.state AS remote_state,
          op.error,
          op.id AS batch_mint_operation_id
        FROM ${this.scope.qualify('coco_cashu_batch_mint_members')} m
        JOIN ${this.scope.qualify('coco_cashu_batch_mint_operations')} op
          ON op.wallet_id = $1 AND op.id = m.operation_id
        LEFT JOIN ${this.scope.qualify('coco_cashu_canonical_mint_quotes')} q
          ON q.wallet_id = $1
         AND q.mint_url = op.mint_url
         AND q.method = op.method
         AND q.quote_id = m.quote_id
        WHERE m.wallet_id = $1

        UNION ALL

        SELECT
          wallet_id, 'operation' AS source,
          'receive:' || id AS id,
          NULL AS legacy_history_id,
          'receive' AS type,
          mint_url,
          COALESCE(unit, 'sat') AS unit,
          amount,
          created_at * 1000 AS created_at,
          updated_at * 1000 AS updated_at,
          state,
          NULL AS quote_id,
          NULL AS payment_request,
          NULL AS token_json,
          input_proofs_json,
          source_json AS metadata,
          id AS operation_id,
          NULL AS remote_state,
          error,
          NULL AS batch_mint_operation_id
        FROM ${this.scope.qualify('coco_cashu_receive_operations')}
        WHERE wallet_id = $1 AND state IN ('finalized', 'rolled_back')

        UNION ALL

        SELECT
          h.wallet_id, 'legacy' AS source,
          'legacy:' || h.id AS id,
          h.id AS legacy_history_id,
          h.type,
          h.mint_url,
          h.unit,
          h.amount,
          h.created_at,
          h.created_at AS updated_at,
          COALESCE(h.state, '') AS state,
          h.quote_id,
          h.payment_request,
          h.token_json,
          NULL AS input_proofs_json,
          h.metadata,
          h.operation_id,
          NULL AS remote_state,
          NULL AS error,
          NULL AS batch_mint_operation_id
        FROM ${this.scope.qualify('coco_cashu_history')} h
        WHERE h.wallet_id = $1
          AND NOT (
            h.operation_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM ${this.scope.qualify('coco_cashu_send_operations')}
              WHERE wallet_id = $1 AND h.type = 'send' AND id = h.operation_id AND state != 'init'
              UNION ALL
              SELECT 1 FROM ${this.scope.qualify('coco_cashu_melt_operations')}
              WHERE wallet_id = $1 AND h.type = 'melt' AND id = h.operation_id
                AND state IN ('prepared', 'executing', 'pending', 'finalized', 'rolling_back', 'rolled_back')
              UNION ALL
              SELECT 1 FROM ${this.scope.qualify('coco_cashu_mint_operations')}
              WHERE wallet_id = $1 AND h.type = 'mint' AND id = h.operation_id AND state != 'init'
              UNION ALL
              SELECT 1 FROM ${this.scope.qualify('coco_cashu_receive_operations')}
              WHERE wallet_id = $1 AND h.type = 'receive' AND id = h.operation_id
                AND state IN ('finalized', 'rolled_back')
            )
          )
          AND NOT (
            h.operation_id IS NULL AND h.quote_id IS NOT NULL AND h.type IN ('mint', 'melt')
            AND EXISTS (
              SELECT 1 FROM ${this.scope.qualify('coco_cashu_mint_operations')}
              WHERE wallet_id = $1 AND h.type = 'mint' AND mint_url = h.mint_url
                AND quote_id = h.quote_id AND state != 'init'
              UNION ALL
              SELECT 1 FROM ${this.scope.qualify('coco_cashu_batch_mint_members')}
              WHERE wallet_id = $1 AND h.type = 'mint' AND mint_url = h.mint_url AND quote_id = h.quote_id
              UNION ALL
              SELECT 1 FROM ${this.scope.qualify('coco_cashu_melt_operations')}
              WHERE wallet_id = $1 AND h.type = 'melt' AND mint_url = h.mint_url AND quote_id = h.quote_id
                AND state IN ('prepared', 'executing', 'pending', 'finalized', 'rolling_back', 'rolled_back')
            )
          )
      ) AS history
      WHERE wallet_id = $1`;
  }
}

type OperationState<T extends HistoryType> = Extract<
  HistoryEntry,
  { source: 'operation'; type: T }
>['state'];

function rowToEntry(row: HistoryProjectionRow): HistoryEntry {
  if (row.source === 'legacy') {
    return projectLegacyHistoryRow(rowToLegacyInput(row));
  }

  const base = {
    id: row.batch_mint_operation_id ? row.id : operationHistoryId(row.type, row.operation_id ?? ''),
    source: 'operation' as const,
    type: row.type,
    createdAt: toNumber(row.created_at, 'created_at'),
    updatedAt: toNumber(row.updated_at, 'updated_at'),
    mintUrl: row.mint_url,
    unit: row.unit ?? 'sat',
    operationId: row.operation_id ?? '',
    amount: deserializeAmount(row.amount),
    ...(row.error ? { error: row.error } : {}),
  };

  switch (row.type) {
    case 'mint':
      return {
        ...base,
        type: 'mint',
        quoteId: row.quote_id ?? '',
        paymentRequest: row.payment_request ?? '',
        state: row.state as OperationState<'mint'>,
        ...(row.remote_state ? { remoteState: row.remote_state } : {}),
        ...(row.batch_mint_operation_id
          ? { batchMintOperationId: row.batch_mint_operation_id }
          : {}),
      };
    case 'melt':
      return {
        ...base,
        type: 'melt',
        quoteId: row.quote_id ?? '',
        state: row.state as OperationState<'melt'>,
      };
    case 'send': {
      const token = parseToken(row.token_json);

      return {
        ...base,
        type: 'send',
        state: row.state as OperationState<'send'>,
        ...(token ? { token } : {}),
      };
    }
    case 'receive': {
      const metadata = parseReceiveSourceMetadata(row.metadata);
      return {
        ...base,
        type: 'receive',
        state: row.state as OperationState<'receive'>,
        ...(metadata ? { metadata } : {}),
        ...(row.state === 'finalized'
          ? {
              token: {
                mint: row.mint_url,
                proofs: parseTokenProofs(row.input_proofs_json),
                unit: row.unit ?? 'sat',
              },
            }
          : {}),
      };
    }
  }
}

function rowToLegacyInput(row: HistoryProjectionRow): LegacyHistoryRowInput {
  return {
    legacyHistoryId: row.legacy_history_id ?? row.id.slice('legacy:'.length),
    type: row.type,
    createdAt: toNumber(row.created_at, 'created_at'),
    mintUrl: row.mint_url,
    unit: row.unit ?? 'sat',
    amount: deserializeAmount(row.amount),
    quoteId: row.quote_id,
    state: row.state || null,
    paymentRequest: row.payment_request,
    token: parseToken(row.token_json),
    metadata: parseMetadata(row.metadata),
    operationId: row.operation_id,
  };
}

function parseTokenProofs(inputProofsJson: string | null): Token['proofs'] {
  const proofs: Token['proofs'] = inputProofsJson ? JSON.parse(inputProofsJson) : [];
  return proofs.map((proof) => ({
    ...proof,
    amount: deserializeAmount(proof.amount),
  }));
}
