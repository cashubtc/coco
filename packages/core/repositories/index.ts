import type { AuthSession } from '@core/models/AuthSession';
import type { HistoryEntry } from '@core/models/History';
import type { Keypair, KeypairPurpose } from '@core/models/Keypair';
import type { MeltQuote } from '@core/models/MeltQuote';
import type { MintQuote } from '@core/models/MintQuote';
import type { MintQuoteRef, QuoteIdentity } from '@core/models/QuoteIdentity';
import type { MeltOperation, MeltOperationState } from '@core/operations/melt/MeltOperation';
import type { MintOperation, MintOperationState } from '@core/operations/mint/MintOperation';
import type {
  ReceiveOperation,
  ReceiveOperationState,
} from '../operations/receive/ReceiveOperation';
import type {
  PaymentRequestReceiveAttempt,
  PaymentRequestReceiveAttemptState,
  PaymentRequestReceiveOperation,
  PaymentRequestReceiveState,
} from '../operations/paymentRequestReceive/PaymentRequestReceiveOperation';
import type { Counter } from '../models/Counter';
import type { Keyset } from '../models/Keyset';
import type { Mint } from '../models/Mint';
import type { SendOperation, SendOperationState } from '../operations/send/SendOperation';
import type { SerializedOutputData } from '../utils.ts';
import type { CoreProof, ProofState } from '../types';
import type { MintMethodRemoteState } from '../operations/mint/MintMethodHandler';
import type { MintSwapPersistence } from '../operations/mintSwap/MintSwapOperationRepository.ts';
import type { BatchMintPersistence } from '../operations/batchMint/BatchMintOperationRepository.ts';

export interface ProofUnitFilter {
  unit?: string;
  units?: string[];
}

/**
 * Persistence contract for mints and their trust state.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface MintRepository {
  isTrustedMint(mintUrl: string): Promise<boolean>;
  /** Look up a single mint by URL, throwing if it doesn't exist. */
  getMintByUrl(mintUrl: string): Promise<Mint>;
  /** Look up a single mint by URL, returning `null` instead of throwing when it doesn't exist. */
  findMintByUrl(mintUrl: string): Promise<Mint | null>;
  getAllMints(): Promise<Mint[]>;
  getAllTrustedMints(): Promise<Mint[]>;
  addNewMint(mint: Mint): Promise<void>;
  addOrUpdateMint(mint: Mint): Promise<void>;
  updateMint(mint: Mint): Promise<void>;
  setMintTrusted(mintUrl: string, trusted: boolean): Promise<void>;
  deleteMint(mintUrl: string): Promise<void>;
}

/**
 * Persistence contract for mint keysets.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface KeysetRepository {
  getKeysetsByMintUrl(mintUrl: string): Promise<Keyset[]>;
  getKeysetById(mintUrl: string, id: string): Promise<Keyset | null>;
  /** Atomically updates metadata while preserving keys; creates an empty-key row if absent. */
  updateKeyset(keyset: Omit<Keyset, 'keypairs' | 'updatedAt'>): Promise<void>;
  /**
   * Stores a keyset and its keys. A keyset id commits to its keys (NUT-02), so keys already
   * stored for this id are kept and incoming keys only backfill a keyset recorded without them.
   * Atomically rejects a write that would replace stored keys with different ones, including
   * concurrent root writes. Inside a transaction, uses the supplied scope. Other metadata,
   * including `finalExpiry`, is replaced by the incoming value.
   */
  addKeyset(keyset: Omit<Keyset, 'updatedAt'>): Promise<void>;
  deleteKeyset(mintUrl: string, keysetId: string): Promise<void>;
}

/**
 * Persistence contract for keyset derivation counters.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface CounterRepository {
  getCounter(mintUrl: string, keysetId: string): Promise<Counter | null>;
  setCounter(mintUrl: string, keysetId: string, counter: number): Promise<void>;
}

/**
 * Persistence contract for wallet proofs.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface ProofRepository {
  saveProofs(mintUrl: string, proofs: CoreProof[]): Promise<void>;
  getReadyProofs(mintUrl: string, filter?: ProofUnitFilter): Promise<CoreProof[]>;
  /**
   * Retrieves all proofs marked as inflight. Can be optionally filtered by a list of mint URLs.
   */
  getInflightProofs(mintUrls?: string[], filter?: ProofUnitFilter): Promise<CoreProof[]>;
  getAllReadyProofs(filter?: ProofUnitFilter): Promise<CoreProof[]>;
  setProofState(mintUrl: string, secrets: string[], state: ProofState): Promise<void>;
  deleteProofs(mintUrl: string, secrets: string[]): Promise<void>;
  getProofsByKeysetId(
    mintUrl: string,
    keysetId: string,
    filter?: ProofUnitFilter,
  ): Promise<CoreProof[]>;
  wipeProofsByKeysetId(mintUrl: string, keysetId: string): Promise<void>;

  /**
   * Reserve proofs for an operation by setting usedByOperationId.
   * Only proofs that are 'ready' and not already reserved can be reserved.
   */
  reserveProofs(mintUrl: string, secrets: string[], operationId: string): Promise<void>;

  /**
   * Release proofs from an operation by clearing usedByOperationId.
   */
  releaseProofs(mintUrl: string, secrets: string[]): Promise<void>;

  /**
   * Set the createdByOperationId for proofs.
   */
  setCreatedByOperation(mintUrl: string, secrets: string[], operationId: string): Promise<void>;

  /**
   * Get a single proof by its secret.
   */
  getProofBySecret(mintUrl: string, secret: string): Promise<CoreProof | null>;

  /**
   * Get proofs matching a batch of secrets for a mint.
   */
  getProofsBySecrets(mintUrl: string, secrets: string[]): Promise<CoreProof[]>;

  /**
   * Get proofs associated with a specific operation (as input or output).
   */
  getProofsByOperationId(mintUrl: string, operationId: string): Promise<CoreProof[]>;

  /**
   * Get available (ready and not reserved) proofs for a mint.
   * This filters out proofs that have usedByOperationId set.
   */
  getAvailableProofs(mintUrl: string, filter?: ProofUnitFilter): Promise<CoreProof[]>;

  /**
   * Get all proofs that are reserved (have usedByOperationId set) and are still in ready state.
   * Used for detecting orphaned reservations during recovery.
   */
  getReservedProofs(): Promise<CoreProof[]>;
}

/**
 * Stores canonical mint quotes.
 *
 * Public mint quote identity is methodless: `{ mintUrl, quoteId }` after mint URL normalization.
 * Method-scoped APIs address the concrete storage row once the quote method is known. Adapters must
 * reject upserts that would create two mint quotes with the same `{ mintUrl, quoteId }` for
 * different methods at the same normalized mint URL. Melt quotes use a separate identity namespace.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface MintQuoteRepository {
  /**
   * Look up a mint quote by its public methodless identity, normalizing `identity.mintUrl` first.
   *
   * Implementations should return the single matching mint quote, return `null` when none exists,
   * and report a quote identity conflict if stored data contains multiple methods for the same
   * normalized `{ mintUrl, quoteId }`.
   */
  getMintQuoteById(identity: QuoteIdentity): Promise<MintQuote | null>;

  /**
   * Look up the exact method-scoped mint quote row, normalizing `mintUrl` before comparison.
   */
  getMintQuote(mintUrl: string, method: string, quoteId: string): Promise<MintQuote | null>;

  /** Storage-only owner of this normalized, method-checked quote. Observations must preserve it. */
  getMintQuoteReservation(quote: MintQuoteRef): Promise<string | null>;

  /** Atomically set an empty reservation. Return false for a missing or occupied row. */
  reserveMintQuote(quote: MintQuoteRef, operationId: string): Promise<boolean>;

  /** Atomically clear only the matching reservation. Return false unless exactly one row changed. */
  releaseMintQuote(quote: MintQuoteRef, operationId: string): Promise<boolean>;

  /**
   * Insert or update the exact method-scoped mint quote row after normalizing `quote.mintUrl`.
   *
   * Upserting the same normalized `{ mintUrl, method, quoteId }` updates that quote. Upserting a
   * different method with the same normalized `{ mintUrl, quoteId }` must fail with a quote
   * identity conflict instead of creating an ambiguous methodless public identity.
   */
  upsertMintQuote(quote: MintQuote): Promise<void>;

  /**
   * Update canonical BOLT11 accounting from a legacy state observation.
   *
   * @deprecated Persist a canonical quote observation with `amountPaid` and `amountIssued`.
   */
  setMintQuoteState(
    mintUrl: string,
    method: string,
    quoteId: string,
    state: MintMethodRemoteState,
    observedAt?: number,
  ): Promise<void>;
  getPendingMintQuotes(method?: string): Promise<MintQuote[]>;
}

/**
 * Persistence contract for legacy mint quotes.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface LegacyMintQuoteRepository {
  getPendingLegacyMintQuotes(mintUrl?: string): Promise<MintQuote[]>;
}

/**
 * Stores canonical melt quotes.
 *
 * Public melt quote identity is methodless: `{ mintUrl, quoteId }` after mint URL normalization.
 * Method-scoped APIs address the concrete storage row once the quote method is known. Adapters must
 * reject upserts that would create two melt quotes with the same `{ mintUrl, quoteId }` for
 * different methods at the same normalized mint URL. Mint quotes use a separate identity namespace.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface MeltQuoteRepository {
  /**
   * Look up a melt quote by its public methodless identity, normalizing `identity.mintUrl` first.
   *
   * Implementations should return the single matching melt quote, return `null` when none exists,
   * and report a quote identity conflict if stored data contains multiple methods for the same
   * normalized `{ mintUrl, quoteId }`.
   */
  getMeltQuoteById(identity: QuoteIdentity): Promise<MeltQuote | null>;

  /**
   * Look up the exact method-scoped melt quote row, normalizing `mintUrl` before comparison.
   */
  getMeltQuote(mintUrl: string, method: string, quoteId: string): Promise<MeltQuote | null>;

  /**
   * Insert or update the exact method-scoped melt quote row after normalizing `quote.mintUrl`.
   *
   * Upserting the same normalized `{ mintUrl, method, quoteId }` updates that quote. Upserting a
   * different method with the same normalized `{ mintUrl, quoteId }` must fail with a quote
   * identity conflict instead of creating an ambiguous methodless public identity. Returns the
   * canonical persisted quote after applying repository normalization.
   */
  upsertMeltQuote(quote: MeltQuote): Promise<MeltQuote>;
  getPendingMeltQuotes(method?: string): Promise<MeltQuote[]>;
}

/**
 * Persistence contract for keypairs and derivation high-water marks.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface KeyRingRepository {
  getPersistedKeyPair(publicKey: string, purpose?: KeypairPurpose): Promise<Keypair | null>;
  setPersistedKeyPair(keyPair: Keypair): Promise<void>;
  deletePersistedKeyPair(publicKey: string, purpose?: KeypairPurpose): Promise<void>;
  getAllPersistedKeyPairs(purpose?: KeypairPurpose): Promise<Keypair[]>;
  getLatestKeyPair(purpose?: KeypairPurpose): Promise<Keypair | null>;
  /** Read the durable allocation high-water mark, or null when none has been recorded. */
  getLastAllocatedIndex(purpose: KeypairPurpose): Promise<number | null>;
  /** Read the greatest derivation index on stored keys for this purpose, or null when absent. */
  getHighestStoredDerivationIndex(purpose: KeypairPurpose): Promise<number | null>;
  /**
   * Persist the allocation high-water mark. The owning scoped command must choose the index and
   * save its keypair in the same repository transaction. This method never opens a transaction.
   */
  setLastAllocatedIndex(purpose: KeypairPurpose, derivationIndex: number): Promise<void>;
}

/**
 * Persistence contract for wallet history projections.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface HistoryProjectionRepository {
  getPaginatedHistoryEntries(limit: number, offset: number): Promise<HistoryEntry[]>;
  getHistoryEntryById(id: string): Promise<HistoryEntry | null>;
}

/**
 * Alias for the wallet history projection persistence contract.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export type HistoryRepository = HistoryProjectionRepository;

/**
 * Persistence contract for Send Operations.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface SendOperationRepository {
  /** Create a new send operation */
  create(operation: SendOperation): Promise<void>;

  /** Update an existing send operation */
  update(operation: SendOperation): Promise<void>;

  /**
   * Conditionally replace an operation when its state and revision still match.
   * Implementations persist `next` with `expectedRevision + 1` and return false on contention.
   */
  transition(input: {
    operationId: string;
    expectedState: SendOperationState;
    expectedRevision: number;
    next: SendOperation;
  }): Promise<boolean>;

  /** Get a send operation by ID */
  getById(id: string): Promise<SendOperation | null>;

  /** Get all send operations in a specific state */
  getByState(state: SendOperationState): Promise<SendOperation[]>;

  /** Get all in-flight operations (state in ['executing', 'pending', 'rolling_back']) */
  getPending(): Promise<SendOperation[]>;

  /** Get all operations for a specific mint */
  getByMintUrl(mintUrl: string): Promise<SendOperation[]>;

  /** Delete a send operation */
  delete(id: string): Promise<void>;
}

/**
 * Persistence contract for Melt Operations.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface MeltOperationRepository {
  /** Create a new melt operation */
  create(operation: MeltOperation): Promise<void>;

  /** Update an existing melt operation, preserving the supplied updatedAt (adapter precision applies). */
  update(operation: MeltOperation): Promise<void>;

  /** Get a melt operation by ID */
  getById(id: string): Promise<MeltOperation | null>;

  /** Get all melt operations in a specific state */
  getByState(state: MeltOperationState): Promise<MeltOperation[]>;

  /** Get all pending operations (state in ['executing', 'pending']) */
  getPending(): Promise<MeltOperation[]>;

  /** Get all operations for a specific mint */
  getByMintUrl(mintUrl: string): Promise<MeltOperation[]>;

  /** Get all operations for a mint/quote pair */
  getByQuoteId(mintUrl: string, quoteId: string): Promise<MeltOperation[]>;

  /** Delete a melt operation */
  delete(id: string): Promise<void>;
}
/**
 * Persistence contract for mint authentication sessions.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface AuthSessionRepository {
  getSession(mintUrl: string): Promise<AuthSession | null>;

  saveSession(session: AuthSession): Promise<void>;

  deleteSession(mintUrl: string): Promise<void>;

  getAllSessions(): Promise<AuthSession[]>;
}

/** Immutable, restore-only output set from a pre-reservation request. */
export interface ArchivedMintOutputs {
  id: string;
  mintUrl: string;
  unit: string;
  quoteIds: string[];
  outputData: SerializedOutputData;
}

/**
 * Persistence contract for Mint Operations.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface MintOperationRepository {
  /** The upgrade is the only writer. Rows here never participate in issuance or history. */
  listArchivedOutputs(): Promise<ArchivedMintOutputs[]>;

  /** Delete once in the same transaction as proof import. Return false if already removed. */
  deleteArchivedOutputs(id: string): Promise<boolean>;

  /** Create a new mint operation */
  create(operation: MintOperation): Promise<void>;

  /** Update an existing mint operation, preserving the supplied updatedAt (adapter timestamp precision applies). */
  update(operation: MintOperation): Promise<void>;

  /** Get a mint operation by ID */
  getById(id: string): Promise<MintOperation | null>;

  /** Get all mint operations in a specific state */
  getByState(state: MintOperationState): Promise<MintOperation[]>;

  /** Get all in-flight operations (state in ['pending', 'executing']) */
  getPending(): Promise<MintOperation[]>;

  /** Get all operations for a specific mint */
  getByMintUrl(mintUrl: string): Promise<MintOperation[]>;

  /** Get all operations for a mint/method/quote tuple */
  getByQuoteId(mintUrl: string, method: string, quoteId: string): Promise<MintOperation[]>;

  /** Delete a mint operation */
  delete(id: string): Promise<void>;
}

/**
 * Persistence contract for Receive Operations.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface ReceiveOperationRepository {
  /** Create a new receive operation */
  create(operation: ReceiveOperation): Promise<void>;

  /** Update an existing receive operation */
  update(operation: ReceiveOperation): Promise<void>;

  /** Atomically compare state/revision and replace the record, incrementing revision once. */
  transition(input: {
    operationId: string;
    expectedState: ReceiveOperationState;
    expectedRevision: number;
    next: ReceiveOperation;
  }): Promise<boolean>;

  /** Get a receive operation by ID */
  getById(id: string): Promise<ReceiveOperation | null>;

  /** Get all receive operations in a specific state */
  getByState(state: ReceiveOperationState): Promise<ReceiveOperation[]>;

  /** Get all pending operations (state in ['executing']) */
  getPending(): Promise<ReceiveOperation[]>;

  /** Get all operations for a specific mint */
  getByMintUrl(mintUrl: string): Promise<ReceiveOperation[]>;

  /** Get a receive operation created for a payment request receive attempt. */
  getByPaymentRequestAttemptId(attemptId: string): Promise<ReceiveOperation | null>;

  /** Delete a receive operation */
  delete(id: string): Promise<void>;
}

/**
 * Persistence contract for Payment Request Receive Operations.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface PaymentRequestReceiveOperationRepository {
  create(operation: PaymentRequestReceiveOperation): Promise<void>;
  update(operation: PaymentRequestReceiveOperation): Promise<void>;
  getById(id: string): Promise<PaymentRequestReceiveOperation | null>;
  getByState(state: PaymentRequestReceiveState): Promise<PaymentRequestReceiveOperation[]>;
  getActiveByRequestId(requestId: string): Promise<PaymentRequestReceiveOperation[]>;
  list(filter?: { state?: PaymentRequestReceiveState }): Promise<PaymentRequestReceiveOperation[]>;
}

/**
 * Persistence contract for Payment Request Receive Attempts.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface PaymentRequestReceiveAttemptRepository {
  create(attempt: PaymentRequestReceiveAttempt): Promise<void>;
  update(attempt: PaymentRequestReceiveAttempt): Promise<void>;
  getById(id: string): Promise<PaymentRequestReceiveAttempt | null>;
  getByRequestOperationId(requestOperationId: string): Promise<PaymentRequestReceiveAttempt[]>;
  getByReceiveOperationId(receiveOperationId: string): Promise<PaymentRequestReceiveAttempt | null>;
  getByTransportMessageId(transportMessageId: string): Promise<PaymentRequestReceiveAttempt | null>;
  getByPayloadHash(
    requestOperationId: string,
    payloadHash: string,
  ): Promise<PaymentRequestReceiveAttempt | null>;
  getByRequestIdAndPayloadHash(
    requestId: string,
    payloadHash: string,
  ): Promise<PaymentRequestReceiveAttempt | null>;
  getByState(state: PaymentRequestReceiveAttemptState): Promise<PaymentRequestReceiveAttempt[]>;
  delete(id: string): Promise<void>;
}

interface RepositoriesBase {
  mintRepository: MintRepository;
  keyRingRepository: KeyRingRepository;
  counterRepository: CounterRepository;
  keysetRepository: KeysetRepository;
  proofRepository: ProofRepository;
  mintQuoteRepository: MintQuoteRepository;
  legacyMintQuoteRepository: LegacyMintQuoteRepository;
  meltQuoteRepository: MeltQuoteRepository;
  historyRepository: HistoryProjectionRepository;
  sendOperationRepository: SendOperationRepository;
  meltOperationRepository: MeltOperationRepository;
  authSessionRepository: AuthSessionRepository;
  mintOperationRepository: MintOperationRepository;
  receiveOperationRepository: ReceiveOperationRepository;
  paymentRequestReceiveOperationRepository: PaymentRequestReceiveOperationRepository;
  paymentRequestReceiveAttemptRepository: PaymentRequestReceiveAttemptRepository;
  /** Mint Swap persistence participates in every Wallet transaction. */
  mintSwap: MintSwapPersistence;
  /** Batch Mint persistence participates in every Wallet transaction. */
  batchMint: BatchMintPersistence;
}

/**
 * Public extension contract for supplied and custom storage adapters.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export interface Repositories extends RepositoriesBase {
  init(): Promise<void>;

  /**
   * Runs one strong Wallet write transaction across the complete repository scope.
   *
   * Successful callbacks commit atomically and failed callbacks roll back completely. Adapters
   * isolate concurrent work and either serialize conflicting writers or reject them with
   * `RepositoryTransactionConflictError`. Callbacks must remain compatible with IndexedDB's
   * transaction lifetime and therefore must not perform remote or unrelated asynchronous work.
   * Use only the scoped repositories passed to the callback and do not nest `withTransaction`.
   */
  withTransaction<T>(fn: (repos: RepositoryTransactionScope) => Promise<T>): Promise<T>;
}

/**
 * Repository set bound to one Wallet transaction.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export type RepositoryTransactionScope = RepositoriesBase;

export { RepositoryTransactionConflictError } from './RepositoryTransactionError.ts';
export * from './memory';
