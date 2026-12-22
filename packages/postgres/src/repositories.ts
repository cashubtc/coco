import type {
  AuthSessionRepository,
  BatchMintPersistence,
  CounterRepository,
  HistoryProjectionRepository,
  KeyRingRepository,
  KeysetRepository,
  LegacyMintQuoteRepository,
  MeltOperationRepository,
  MeltQuoteRepository,
  MintOperationRepository,
  MintQuoteRepository,
  MintRepository,
  MintSwapPersistence,
  PaymentRequestReceiveAttemptRepository,
  PaymentRequestReceiveOperationRepository,
  ProofRepository,
  ReceiveOperationRepository,
  Repositories,
  RepositoryTransactionScope,
  SendOperationRepository,
} from '@cashu/coco-core/adapter';
import type { PostgresDatabase } from './database.ts';
import type { PostgresMigrationMode } from './schema.ts';
import { migratePostgresSchema, verifyPostgresSchema, WALLET_TABLES } from './schema.ts';
import { PostgresScopedExecutor } from './scope.ts';
import { PostgresAuthSessionRepository } from './repositories/AuthSessionRepository.ts';
import { PostgresBatchMintOperationRepository } from './repositories/BatchMintOperationRepository.ts';
import { PostgresCounterRepository } from './repositories/CounterRepository.ts';
import { PostgresHistoryRepository } from './repositories/HistoryRepository.ts';
import { PostgresKeyRingRepository } from './repositories/KeyRingRepository.ts';
import { PostgresKeysetRepository } from './repositories/KeysetRepository.ts';
import { PostgresLegacyMintQuoteRepository } from './repositories/LegacyMintQuoteRepository.ts';
import { PostgresMeltOperationRepository } from './repositories/MeltOperationRepository.ts';
import { PostgresMeltQuoteRepository } from './repositories/MeltQuoteRepository.ts';
import { PostgresMintOperationRepository } from './repositories/MintOperationRepository.ts';
import { PostgresMintQuoteRepository } from './repositories/MintQuoteRepository.ts';
import { PostgresMintRepository } from './repositories/MintRepository.ts';
import { PostgresMintSwapOperationRepository } from './repositories/MintSwapOperationRepository.ts';
import {
  PostgresPaymentRequestReceiveAttemptRepository,
  PostgresPaymentRequestReceiveOperationRepository,
} from './repositories/PaymentRequestReceiveRepository.ts';
import { PostgresProofRepository } from './repositories/ProofRepository.ts';
import { PostgresReceiveOperationRepository } from './repositories/ReceiveOperationRepository.ts';
import { PostgresSendOperationRepository } from './repositories/SendOperationRepository.ts';

export interface PostgresRepositoriesOptions {
  /** Driver-agnostic PostgreSQL database handle supplied by the host. */
  readonly database: PostgresDatabase;
  /** Wallet isolation key stored in `wallet_id` and applied via transaction-local RLS GUC. Defaults to `'default'`. */
  readonly walletId?: string;
  /** Schema containing the Coco tables. Defaults to `'public'`. */
  readonly schema?: string;
  /** Transaction-local PostgreSQL setting read by RLS policies. Defaults to `'coco.wallet_id'`. */
  readonly guc?: string;
  /** Schema migration policy executed during `init()`. Defaults to `'auto'`. */
  readonly migrations?: PostgresMigrationMode;
  /** Optional transaction-local `lock_timeout` in milliseconds for wallet write transactions. */
  readonly lockTimeoutMs?: number;
  /** Optional transaction-local `statement_timeout` in milliseconds. */
  readonly statementTimeoutMs?: number;
}

export function validateMigrationMode(mode: PostgresMigrationMode): void {
  if (mode !== 'auto' && mode !== 'verify' && mode !== 'skip') {
    throw new TypeError(`Invalid PostgresMigrationMode: ${String(mode)}`);
  }
}

function createRepositoryScope(scope: PostgresScopedExecutor): RepositoryTransactionScope {
  return {
    mintRepository: new PostgresMintRepository(scope),
    keyRingRepository: new PostgresKeyRingRepository(scope),
    counterRepository: new PostgresCounterRepository(scope),
    keysetRepository: new PostgresKeysetRepository(scope),
    proofRepository: new PostgresProofRepository(scope),
    mintQuoteRepository: new PostgresMintQuoteRepository(scope),
    legacyMintQuoteRepository: new PostgresLegacyMintQuoteRepository(scope),
    meltQuoteRepository: new PostgresMeltQuoteRepository(scope),
    historyRepository: new PostgresHistoryRepository(scope),
    sendOperationRepository: new PostgresSendOperationRepository(scope),
    meltOperationRepository: new PostgresMeltOperationRepository(scope),
    authSessionRepository: new PostgresAuthSessionRepository(scope),
    mintOperationRepository: new PostgresMintOperationRepository(scope),
    receiveOperationRepository: new PostgresReceiveOperationRepository(scope),
    paymentRequestReceiveOperationRepository: new PostgresPaymentRequestReceiveOperationRepository(
      scope,
    ),
    paymentRequestReceiveAttemptRepository: new PostgresPaymentRequestReceiveAttemptRepository(
      scope,
    ),
    mintSwap: { operationRepository: new PostgresMintSwapOperationRepository(scope) },
    batchMint: { operationRepository: new PostgresBatchMintOperationRepository(scope) },
  };
}

/**
 * Wallet-scoped PostgreSQL repository implementation for Coco.
 *
 * Every query runs inside a transaction-local RLS scope and explicitly filters by `wallet_id`.
 * `withTransaction()` serializes concurrent writers for the same `(schema, walletId)` with a
 * transaction-scoped PostgreSQL advisory lock while allowing different wallets to run in parallel.
 */
export class PostgresRepositories implements Repositories {
  readonly mintRepository: MintRepository;
  readonly keyRingRepository: KeyRingRepository;
  readonly counterRepository: CounterRepository;
  readonly keysetRepository: KeysetRepository;
  readonly proofRepository: ProofRepository;
  readonly mintQuoteRepository: MintQuoteRepository;
  readonly legacyMintQuoteRepository: LegacyMintQuoteRepository;
  readonly meltQuoteRepository: MeltQuoteRepository;
  readonly historyRepository: HistoryProjectionRepository;
  readonly sendOperationRepository: SendOperationRepository;
  readonly meltOperationRepository: MeltOperationRepository;
  readonly authSessionRepository: AuthSessionRepository;
  readonly mintOperationRepository: MintOperationRepository;
  readonly receiveOperationRepository: ReceiveOperationRepository;
  readonly paymentRequestReceiveOperationRepository: PaymentRequestReceiveOperationRepository;
  readonly paymentRequestReceiveAttemptRepository: PaymentRequestReceiveAttemptRepository;
  readonly mintSwap: MintSwapPersistence;
  readonly batchMint: BatchMintPersistence;

  readonly walletId: string;
  readonly schema: string;
  readonly guc: string;
  readonly migrations: PostgresMigrationMode;

  private readonly scope: PostgresScopedExecutor;

  constructor(options: PostgresRepositoriesOptions) {
    const migrations = options.migrations ?? 'auto';
    validateMigrationMode(migrations);
    this.scope = new PostgresScopedExecutor(options);
    this.walletId = this.scope.walletId;
    this.schema = this.scope.schema;
    this.guc = this.scope.guc;
    this.migrations = migrations;

    const repositories = createRepositoryScope(this.scope);
    this.mintRepository = repositories.mintRepository;
    this.keyRingRepository = repositories.keyRingRepository;
    this.counterRepository = repositories.counterRepository;
    this.keysetRepository = repositories.keysetRepository;
    this.proofRepository = repositories.proofRepository;
    this.mintQuoteRepository = repositories.mintQuoteRepository;
    this.legacyMintQuoteRepository = repositories.legacyMintQuoteRepository;
    this.meltQuoteRepository = repositories.meltQuoteRepository;
    this.historyRepository = repositories.historyRepository;
    this.sendOperationRepository = repositories.sendOperationRepository;
    this.meltOperationRepository = repositories.meltOperationRepository;
    this.authSessionRepository = repositories.authSessionRepository;
    this.mintOperationRepository = repositories.mintOperationRepository;
    this.receiveOperationRepository = repositories.receiveOperationRepository;
    this.paymentRequestReceiveOperationRepository =
      repositories.paymentRequestReceiveOperationRepository;
    this.paymentRequestReceiveAttemptRepository =
      repositories.paymentRequestReceiveAttemptRepository;
    this.mintSwap = repositories.mintSwap;
    this.batchMint = repositories.batchMint;
  }

  async init(): Promise<void> {
    if (this.migrations === 'skip') return;
    if (this.migrations === 'verify') {
      await verifyPostgresSchema(this.scope.database, {
        schema: this.schema,
        guc: this.guc,
      });
      return;
    }
    await migratePostgresSchema(this.scope.database, {
      schema: this.schema,
      guc: this.guc,
    });
  }

  async withTransaction<T>(fn: (repos: RepositoryTransactionScope) => Promise<T>): Promise<T> {
    return this.scope.runWalletTransaction(async (tx) => {
      const bound = this.scope.bind(tx);
      return fn(createRepositoryScope(bound));
    });
  }

  /**
   * Atomically delete all persisted rows belonging to this wallet across every Coco wallet table.
   *
   * Executes inside the wallet's RLS-scoped write transaction, so it works under a least-privilege
   * `NOBYPASSRLS` runtime role and leaves every other wallet's rows untouched.
   */
  async deleteWalletData(): Promise<void> {
    await this.scope.runWalletTransaction(async (tx) => {
      for (const table of WALLET_TABLES) {
        await tx.query(`DELETE FROM ${this.scope.qualify(table)} WHERE wallet_id = $1`, [
          this.walletId,
        ]);
      }
    });
  }
}

export {
  PostgresMintRepository,
  PostgresKeyRingRepository,
  PostgresCounterRepository,
  PostgresKeysetRepository,
  PostgresProofRepository,
  PostgresMintQuoteRepository,
  PostgresLegacyMintQuoteRepository,
  PostgresMeltQuoteRepository,
  PostgresHistoryRepository,
  PostgresSendOperationRepository,
  PostgresMeltOperationRepository,
  PostgresAuthSessionRepository,
  PostgresMintOperationRepository,
  PostgresReceiveOperationRepository,
  PostgresPaymentRequestReceiveOperationRepository,
  PostgresPaymentRequestReceiveAttemptRepository,
  PostgresMintSwapOperationRepository,
  PostgresBatchMintOperationRepository,
};
