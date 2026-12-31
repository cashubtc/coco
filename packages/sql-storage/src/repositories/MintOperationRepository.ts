import type { ArchivedMintOutputs, MintOperationRepository } from '@cashu/coco-core/adapter';
import { deserializeAmount, serializeAmount, stringifyJson } from '@cashu/coco-core/adapter';
import type { SqlDatabase, SqlValue } from '../index.ts';

type MintOperation = NonNullable<Awaited<ReturnType<MintOperationRepository['getById']>>>;
type MintOperationState = Parameters<MintOperationRepository['getByState']>[0];
type MintMethod = MintOperation['method'];
type MintMethodData = MintOperation['methodData'];
type MintOperationFailure = NonNullable<MintOperation['terminalFailure']>;

interface MintOperationRow {
  id: string;
  mintUrl: string;
  quoteId: string | null;
  state: MintOperationState;
  createdAt: number;
  updatedAt: number;
  error: string | null;
  method: MintMethod;
  methodDataJson: string;
  amount: string | number | null;
  startingAmountIssued: string | number | null;
  unit: string | null;
  request: string | null;
  expiry: number | null;
  pubkey: string | null;
  lastObservedRemoteState: string | null;
  lastObservedRemoteStateAt: number | null;
  terminalFailureJson: string | null;
  outputDataJson: string | null;
}

const persistedStates = ['pending', 'executing', 'finalized', 'failed'] as const;

const isPersistedState = (state: string): state is (typeof persistedStates)[number] =>
  persistedStates.includes(state as (typeof persistedStates)[number]);

const normalizeState = (state: string): MintOperationState => {
  if (state === 'pending' || state === 'executing' || state === 'finalized' || state === 'failed') {
    return state;
  }
  return 'init';
};

const requireQuoteId = (row: MintOperationRow): string => {
  if (!row.quoteId || row.quoteId.trim() === '') {
    throw new Error(`MintOperation ${row.id} is missing required quoteId`);
  }

  return row.quoteId;
};

const rowToOperation = (row: MintOperationRow): MintOperation => {
  const quoteId = requireQuoteId(row);
  const base = {
    id: row.id,
    mintUrl: row.mintUrl,
    method: row.method,
    methodData: JSON.parse(row.methodDataJson) as MintMethodData,
    createdAt: row.createdAt * 1000,
    updatedAt: row.updatedAt * 1000,
    error: row.error ?? undefined,
    ...(row.terminalFailureJson
      ? { terminalFailure: JSON.parse(row.terminalFailureJson) as MintOperationFailure }
      : {}),
  };

  const intent = {
    amount: deserializeAmount(row.amount ?? 0),
    unit: row.unit ?? '',
  };

  if (!isPersistedState(row.state)) {
    return {
      ...base,
      ...intent,
      state: 'init',
      quoteId,
    };
  }

  return {
    ...base,
    ...intent,
    state: normalizeState(row.state),
    quoteId,
    request: row.request ?? '',
    expiry: row.expiry ?? null,
    pubkey: row.pubkey ?? undefined,
    ...(row.state !== 'pending' &&
    row.startingAmountIssued !== null &&
    row.startingAmountIssued !== undefined
      ? { startingAmountIssued: deserializeAmount(row.startingAmountIssued) }
      : {}),
    outputData: row.outputDataJson ? JSON.parse(row.outputDataJson) : { keep: [], send: [] },
  } as MintOperation;
};

const serializeStartingAmountIssued = (operation: MintOperation) =>
  'startingAmountIssued' in operation && operation.startingAmountIssued !== undefined
    ? serializeAmount(operation.startingAmountIssued)
    : null;

const operationToParams = (operation: MintOperation): SqlValue[] => {
  const createdAtSeconds = Math.floor(operation.createdAt / 1000);
  const updatedAtSeconds = Math.floor(operation.updatedAt / 1000);
  const methodDataJson = stringifyJson(operation.methodData);

  if (operation.state === 'init') {
    return [
      operation.id,
      operation.mintUrl,
      operation.quoteId,
      operation.state,
      createdAtSeconds,
      updatedAtSeconds,
      operation.error ?? null,
      operation.method,
      methodDataJson,
      serializeAmount(operation.amount),
      operation.unit,
      null,
      null,
      null,
      null,
      null,
      operation.terminalFailure ? JSON.stringify(operation.terminalFailure) : null,
      null,
      null,
    ];
  }

  return [
    operation.id,
    operation.mintUrl,
    operation.quoteId,
    operation.state,
    createdAtSeconds,
    updatedAtSeconds,
    operation.error ?? null,
    operation.method,
    methodDataJson,
    serializeAmount(operation.amount),
    operation.unit,
    operation.request,
    operation.expiry,
    operation.pubkey ?? null,
    null,
    null,
    operation.terminalFailure ? JSON.stringify(operation.terminalFailure) : null,
    JSON.stringify(operation.outputData),
    serializeStartingAmountIssued(operation),
  ];
};

export class SqliteMintOperationRepository implements MintOperationRepository {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  async create(operation: MintOperation): Promise<void> {
    const exists = await this.db.get<{ id: string }>(
      'SELECT id FROM coco_cashu_mint_operations WHERE id = ? LIMIT 1',
      [operation.id],
    );
    if (exists) {
      throw new Error(`MintOperation with id ${operation.id} already exists`);
    }

    const params = operationToParams(operation);
    await this.db.run(
      `INSERT INTO coco_cashu_mint_operations
        (id, mintUrl, quoteId, state, createdAt, updatedAt, error, method, methodDataJson, amount, unit, request, expiry, pubkey, lastObservedRemoteState, lastObservedRemoteStateAt, terminalFailureJson, outputDataJson, startingAmountIssued)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params,
    );
  }

  async update(operation: MintOperation): Promise<void> {
    const exists = await this.db.get<{ id: string }>(
      'SELECT id FROM coco_cashu_mint_operations WHERE id = ? LIMIT 1',
      [operation.id],
    );
    if (!exists) {
      throw new Error(`MintOperation with id ${operation.id} not found`);
    }

    const updatedAtSeconds = Math.floor(operation.updatedAt / 1000);

    if (operation.state === 'init') {
      await this.db.run(
        `UPDATE coco_cashu_mint_operations
         SET quoteId = ?, state = ?, updatedAt = ?, error = ?, method = ?, methodDataJson = ?, amount = ?, unit = ?, terminalFailureJson = ?, startingAmountIssued = NULL
         WHERE id = ?`,
        [
          operation.quoteId,
          operation.state,
          updatedAtSeconds,
          operation.error ?? null,
          operation.method,
          stringifyJson(operation.methodData),
          serializeAmount(operation.amount),
          operation.unit,
          operation.terminalFailure ? JSON.stringify(operation.terminalFailure) : null,
          operation.id,
        ],
      );
      return;
    }

    await this.db.run(
      `UPDATE coco_cashu_mint_operations
       SET quoteId = ?, state = ?, updatedAt = ?, error = ?, method = ?, methodDataJson = ?, amount = ?, unit = ?, request = ?, expiry = ?, pubkey = ?, lastObservedRemoteState = ?, lastObservedRemoteStateAt = ?, terminalFailureJson = ?, outputDataJson = ?, startingAmountIssued = ?
       WHERE id = ?`,
      [
        operation.quoteId,
        operation.state,
        updatedAtSeconds,
        operation.error ?? null,
        operation.method,
        stringifyJson(operation.methodData),
        serializeAmount(operation.amount),
        operation.unit,
        operation.request,
        operation.expiry,
        operation.pubkey ?? null,
        null,
        null,
        operation.terminalFailure ? JSON.stringify(operation.terminalFailure) : null,
        JSON.stringify(operation.outputData),
        serializeStartingAmountIssued(operation),
        operation.id,
      ],
    );
  }

  async getById(id: string): Promise<MintOperation | null> {
    const row = await this.db.get<MintOperationRow>(
      'SELECT * FROM coco_cashu_mint_operations WHERE id = ?',
      [id],
    );
    return row ? rowToOperation(row) : null;
  }

  async getByState(state: MintOperationState): Promise<MintOperation[]> {
    const rows = await this.db.all<MintOperationRow>(
      'SELECT * FROM coco_cashu_mint_operations WHERE state = ?',
      [state],
    );
    return rows.map(rowToOperation);
  }

  async listArchivedOutputs(): Promise<ArchivedMintOutputs[]> {
    const rows = await this.db.all<{ data: string }>('SELECT data FROM coco_cashu_mint_restore');
    return rows.map(({ data }) => JSON.parse(data));
  }

  async deleteArchivedOutputs(id: string): Promise<boolean> {
    return (
      (await this.db.run('DELETE FROM coco_cashu_mint_restore WHERE id = ?', [id])).changes === 1
    );
  }

  async getPending(): Promise<MintOperation[]> {
    const rows = await this.db.all<MintOperationRow>(
      "SELECT * FROM coco_cashu_mint_operations WHERE state IN ('pending', 'executing')",
    );
    return rows.map(rowToOperation);
  }

  async getByMintUrl(mintUrl: string): Promise<MintOperation[]> {
    const rows = await this.db.all<MintOperationRow>(
      'SELECT * FROM coco_cashu_mint_operations WHERE mintUrl = ?',
      [mintUrl],
    );
    return rows.map(rowToOperation);
  }

  async getByQuoteId(mintUrl: string, method: string, quoteId: string): Promise<MintOperation[]> {
    const rows = await this.db.all<MintOperationRow>(
      `SELECT * FROM coco_cashu_mint_operations
       WHERE mintUrl = ? AND method = ? AND quoteId = ?
       ORDER BY createdAt ASC, id ASC`,
      [mintUrl, method, quoteId],
    );
    return rows.map(rowToOperation);
  }

  async delete(id: string): Promise<void> {
    await this.db.run('DELETE FROM coco_cashu_mint_operations WHERE id = ?', [id]);
  }
}
