import type {
  PaymentRequestReceiveAttempt,
  PaymentRequestReceiveAttemptRepository,
  PaymentRequestReceiveAttemptState,
  PaymentRequestReceiveOperation,
  PaymentRequestReceiveOperationRepository,
  PaymentRequestReceiveState,
  PaymentRequestReceiveTransport,
} from '@cashu/coco-core/adapter';
import {
  deserializeAmount,
  normalizeMintUrl,
  serializeAmount,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresValue } from '../database.ts';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { getUnixTimeSeconds, toNumber, toOptionalNumber } from './utils.ts';

interface OperationRow {
  id: string;
  request_id: string | null;
  encoded_request: string;
  state: PaymentRequestReceiveState;
  transport: PaymentRequestReceiveTransport;
  amount: string;
  unit: string;
  mints_json: string;
  single_use: boolean;
  description: string | null;
  created_at: PostgresInt;
  updated_at: PostgresInt;
  error: string | null;
  completed_at: PostgresInt | null;
}

interface AttemptRow {
  id: string;
  request_operation_id: string;
  request_id: string | null;
  transport: PaymentRequestReceiveTransport;
  transport_message_id: string | null;
  payload_hash: string;
  sender_pubkey: string | null;
  memo: string | null;
  mint_url: string;
  unit: string;
  gross_amount: string;
  fee: string | null;
  net_amount: string | null;
  receive_operation_id: string | null;
  state: PaymentRequestReceiveAttemptState;
  error: string | null;
  payload_json: string | null;
  created_at: PostgresInt;
  updated_at: PostgresInt;
}

function rowToOperation(row: OperationRow): PaymentRequestReceiveOperation {
  const completedAt = toOptionalNumber(row.completed_at, 'completed_at');
  return {
    id: row.id,
    requestId: row.request_id ?? undefined,
    encodedRequest: row.encoded_request,
    state: row.state,
    transport: row.transport,
    amount: deserializeAmount(row.amount),
    unit: row.unit,
    mints: JSON.parse(row.mints_json) as string[],
    singleUse: row.single_use,
    description: row.description ?? undefined,
    createdAt: toNumber(row.created_at, 'created_at') * 1000,
    updatedAt: toNumber(row.updated_at, 'updated_at') * 1000,
    error: row.error ?? undefined,
    completedAt: completedAt === undefined ? undefined : completedAt * 1000,
  };
}

function rowToAttempt(row: AttemptRow): PaymentRequestReceiveAttempt {
  const payload = row.payload_json
    ? (JSON.parse(row.payload_json) as PaymentRequestReceiveAttempt['payload'])
    : undefined;
  return {
    id: row.id,
    requestOperationId: row.request_operation_id,
    requestId: row.request_id ?? undefined,
    transport: row.transport,
    transportMessageId: row.transport_message_id ?? undefined,
    payloadHash: row.payload_hash,
    senderPubkey: row.sender_pubkey ?? undefined,
    memo: row.memo ?? undefined,
    mintUrl: row.mint_url,
    unit: row.unit,
    grossAmount: deserializeAmount(row.gross_amount),
    fee: row.fee === null ? undefined : deserializeAmount(row.fee),
    netAmount: row.net_amount === null ? undefined : deserializeAmount(row.net_amount),
    receiveOperationId: row.receive_operation_id ?? undefined,
    state: row.state,
    error: row.error ?? undefined,
    payload,
    createdAt: toNumber(row.created_at, 'created_at') * 1000,
    updatedAt: toNumber(row.updated_at, 'updated_at') * 1000,
  };
}

function operationValues(
  operation: PaymentRequestReceiveOperation,
  updatedAt: number,
): PostgresValue[] {
  return [
    operation.id,
    operation.requestId ?? null,
    operation.encodedRequest,
    operation.state,
    operation.transport,
    serializeAmount(operation.amount),
    operation.unit,
    JSON.stringify(operation.mints.map(normalizeMintUrl)),
    operation.singleUse,
    operation.description ?? null,
    updatedAt,
    operation.error ?? null,
    operation.completedAt === undefined ? null : Math.floor(operation.completedAt / 1000),
  ];
}

function attemptValues(attempt: PaymentRequestReceiveAttempt, updatedAt: number): PostgresValue[] {
  return [
    attempt.id,
    attempt.requestId ?? null,
    attempt.transport,
    attempt.transportMessageId ?? null,
    attempt.payloadHash,
    attempt.senderPubkey ?? null,
    attempt.memo ?? null,
    normalizeMintUrl(attempt.mintUrl),
    attempt.unit,
    serializeAmount(attempt.grossAmount),
    attempt.fee === undefined ? null : serializeAmount(attempt.fee),
    attempt.netAmount === undefined ? null : serializeAmount(attempt.netAmount),
    attempt.receiveOperationId ?? null,
    attempt.state,
    attempt.error ?? null,
    attempt.payload ? stringifyJson(attempt.payload) : null,
    updatedAt,
  ];
}

export class PostgresPaymentRequestReceiveOperationRepository implements PaymentRequestReceiveOperationRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async create(operation: PaymentRequestReceiveOperation): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_payment_request_receive_operations')}
          (wallet_id, id, request_id, encoded_request, state, transport, amount, unit, mints_json,
           single_use, description, updated_at, error, completed_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          this.scope.walletId,
          ...operationValues(operation, Math.floor(operation.updatedAt / 1000)),
          Math.floor(operation.createdAt / 1000),
        ],
      );
    });
  }

  async update(operation: PaymentRequestReceiveOperation): Promise<void> {
    const updatedAt = getUnixTimeSeconds();
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_payment_request_receive_operations')}
         SET request_id = $3, encoded_request = $4, state = $5, transport = $6, amount = $7,
             unit = $8, mints_json = $9, single_use = $10, description = $11, updated_at = $12,
             error = $13, completed_at = $14
         WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, ...operationValues(operation, updatedAt)],
      );
    });
  }

  async getById(id: string): Promise<PaymentRequestReceiveOperation | null> {
    const [operation] = await this.select('AND id = $2', [id]);
    return operation ?? null;
  }

  async getByState(state: PaymentRequestReceiveState): Promise<PaymentRequestReceiveOperation[]> {
    return this.select('AND state = $2', [state]);
  }

  async getActiveByRequestId(requestId: string): Promise<PaymentRequestReceiveOperation[]> {
    return this.select("AND state = 'active' AND request_id = $2", [requestId]);
  }

  async list(filter?: {
    state?: PaymentRequestReceiveState;
  }): Promise<PaymentRequestReceiveOperation[]> {
    return filter?.state ? this.getByState(filter.state) : this.select('', []);
  }

  private async select(
    filter: string,
    values: string[],
  ): Promise<PaymentRequestReceiveOperation[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<OperationRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_payment_request_receive_operations')}
         WHERE wallet_id = $1 ${filter}`,
        [this.scope.walletId, ...values],
      );
      return rows.map(rowToOperation);
    });
  }
}

export class PostgresPaymentRequestReceiveAttemptRepository implements PaymentRequestReceiveAttemptRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async create(attempt: PaymentRequestReceiveAttempt): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_payment_request_receive_attempts')}
          (wallet_id, id, request_id, transport, transport_message_id, payload_hash, sender_pubkey,
           memo, mint_url, unit, gross_amount, fee, net_amount, receive_operation_id, state, error,
           payload_json, updated_at, request_operation_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
                 $17, $18, $19, $20)`,
        [
          this.scope.walletId,
          ...attemptValues(attempt, Math.floor(attempt.updatedAt / 1000)),
          attempt.requestOperationId,
          Math.floor(attempt.createdAt / 1000),
        ],
      );
    });
  }

  async update(attempt: PaymentRequestReceiveAttempt): Promise<void> {
    const updatedAt = getUnixTimeSeconds();
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_payment_request_receive_attempts')}
         SET request_id = $3, transport = $4, transport_message_id = $5, payload_hash = $6,
             sender_pubkey = $7, memo = $8, mint_url = $9, unit = $10, gross_amount = $11,
             fee = $12, net_amount = $13, receive_operation_id = $14, state = $15, error = $16,
             payload_json = $17, updated_at = $18
         WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, ...attemptValues(attempt, updatedAt)],
      );
    });
  }

  async getById(id: string): Promise<PaymentRequestReceiveAttempt | null> {
    return this.find('id = $2', [id]);
  }

  async getByRequestOperationId(
    requestOperationId: string,
  ): Promise<PaymentRequestReceiveAttempt[]> {
    return this.select('request_operation_id = $2', [requestOperationId]);
  }

  async getByReceiveOperationId(
    receiveOperationId: string,
  ): Promise<PaymentRequestReceiveAttempt | null> {
    return this.find('receive_operation_id = $2', [receiveOperationId]);
  }

  async getByTransportMessageId(
    transportMessageId: string,
  ): Promise<PaymentRequestReceiveAttempt | null> {
    return this.find('transport_message_id = $2', [transportMessageId]);
  }

  async getByPayloadHash(
    requestOperationId: string,
    payloadHash: string,
  ): Promise<PaymentRequestReceiveAttempt | null> {
    return this.find('request_operation_id = $2 AND payload_hash = $3', [
      requestOperationId,
      payloadHash,
    ]);
  }

  async getByRequestIdAndPayloadHash(
    requestId: string,
    payloadHash: string,
  ): Promise<PaymentRequestReceiveAttempt | null> {
    return this.find(
      `request_id = $2 AND payload_hash = $3
       ORDER BY (state = 'finalized') DESC, created_at ASC LIMIT 1`,
      [requestId, payloadHash],
    );
  }

  async getByState(
    state: PaymentRequestReceiveAttemptState,
  ): Promise<PaymentRequestReceiveAttempt[]> {
    return this.select('state = $2', [state]);
  }

  async delete(id: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_payment_request_receive_attempts')}
         WHERE wallet_id = $1 AND id = $2`,
        [this.scope.walletId, id],
      );
    });
  }

  private async find(
    where: string,
    values: string[],
  ): Promise<PaymentRequestReceiveAttempt | null> {
    const [attempt] = await this.select(where, values);
    return attempt ?? null;
  }

  private async select(where: string, values: string[]): Promise<PaymentRequestReceiveAttempt[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<AttemptRow>(
        `SELECT * FROM ${this.scope.qualify('coco_cashu_payment_request_receive_attempts')}
         WHERE wallet_id = $1 AND ${where}`,
        [this.scope.walletId, ...values],
      );
      return rows.map(rowToAttempt);
    });
  }
}
