/**
 * Durable lifecycle: prepared → executing → finalized (or rolled_back after proven non-effect).
 * Preparation commits inputs and Output Allocation. Execution adds v3 witnesses before submission.
 * `init` is an in-memory draft; persisted legacy init rows remain readable for upgrade recovery.
 */
export type ReceiveOperationState = 'init' | 'prepared' | 'executing' | 'finalized' | 'rolled_back';

import { isBlsKeyset, type Amount, type Proof } from '@cashu/cashu-ts';
import {
  getSecretsFromSerializedOutputData,
  type SerializedOutput,
  type SerializedOutputData,
} from '../../utils';
import { normalizeUnitAmount, type UnitAmount } from '../../amounts.ts';

export type ReceiveOperationSource =
  | { type: 'manual-token' }
  | {
      type: 'payment-request';
      requestOperationId: string;
      requestId?: string;
      attemptId: string;
      transport: 'inband' | 'nostr' | 'post';
      transportMessageId?: string;
      senderPubkey?: string;
      memo?: string;
    };

// ============================================================================
// Base and Data Interfaces
// ============================================================================

/**
 * Base fields present in all receive operations
 */
interface ReceiveOperationBase {
  /** Unique identifier for this operation */
  id: string;

  /** Monotonic persistence revision; absent on legacy records and interpreted as zero. */
  revision?: number;

  /** The mint URL for this operation */
  mintUrl: string;

  /** Unit declared by the received token */
  unit: string;

  /** The amount received (sum of input proofs) */
  amount: Amount;

  /** Proofs contained in the received token (prepared for receiving) */
  inputProofs: Proof[];

  /** Timestamp when the operation was created */
  createdAt: number;

  /** Timestamp when the operation was last updated */
  updatedAt: number;

  /** Error message if the operation failed */
  error?: string;

  /** Optional origin metadata for receives created by higher-level sagas. */
  source?: ReceiveOperationSource;
}

/**
 * Data set during the prepare phase
 */
interface PreparedData {
  /** Fees charged for the receive operation */
  fee: Amount;

  /** Serialized OutputData. Public snapshots omit v3 spending keys and blank v3 blinders. */
  outputData: SerializedOutputData;
}

// ============================================================================
// State-specific Operation Types
// ============================================================================

/**
 * Initial state - operation just created, token decoded
 */
export interface InitReceiveOperation extends ReceiveOperationBase {
  state: 'init';
}

/**
 * Prepared state - outputs created, ready to execute
 */
export interface PreparedReceiveOperation extends ReceiveOperationBase, PreparedData {
  state: 'prepared';
}

/**
 * Executing state - receive in progress
 */
export interface ExecutingReceiveOperation extends ReceiveOperationBase, PreparedData {
  state: 'executing';
}

/**
 * Finalized state - proofs saved, operation complete
 */
export interface FinalizedReceiveOperation extends ReceiveOperationBase, PreparedData {
  state: 'finalized';
}

/**
 * Rolled back state - operation failed or aborted
 */
export interface RolledBackReceiveOperation extends ReceiveOperationBase, PreparedData {
  state: 'rolled_back';
}

// ============================================================================
// Union Type
// ============================================================================

/**
 * Discriminated union of all receive operation states.
 */
export type ReceiveOperation =
  | InitReceiveOperation
  | PreparedReceiveOperation
  | ExecutingReceiveOperation
  | FinalizedReceiveOperation
  | RolledBackReceiveOperation;

// ============================================================================
// Utility Types
// ============================================================================

/**
 * Any operation that has been prepared (has PreparedData)
 */
export type PreparedOrLaterOperation =
  | PreparedReceiveOperation
  | ExecutingReceiveOperation
  | FinalizedReceiveOperation
  | RolledBackReceiveOperation;

/**
 * Terminal states - operation is finished
 */
export type TerminalReceiveOperation = FinalizedReceiveOperation | RolledBackReceiveOperation;

// ============================================================================
// Type Guards
// ============================================================================

export function isInitOperation(op: ReceiveOperation): op is InitReceiveOperation {
  return op.state === 'init';
}

export function isPreparedOperation(op: ReceiveOperation): op is PreparedReceiveOperation {
  return op.state === 'prepared';
}

export function isExecutingOperation(op: ReceiveOperation): op is ExecutingReceiveOperation {
  return op.state === 'executing';
}

export function isFinalizedOperation(op: ReceiveOperation): op is FinalizedReceiveOperation {
  return op.state === 'finalized';
}

export function isRolledBackOperation(op: ReceiveOperation): op is RolledBackReceiveOperation {
  return op.state === 'rolled_back';
}

export function hasPreparedData(op: ReceiveOperation): op is PreparedOrLaterOperation {
  return op.state !== 'init';
}

export function isTerminalOperation(op: ReceiveOperation): op is TerminalReceiveOperation {
  return op.state === 'finalized' || op.state === 'rolled_back';
}

// ============================================================================
// Helpers
// ============================================================================

export function getOutputProofSecrets(op: PreparedOrLaterOperation): string[] {
  const { keepSecrets, sendSecrets } = getSecretsFromSerializedOutputData(op.outputData);
  return [...keepSecrets, ...sendSecrets];
}

// ============================================================================
// Factory Function
// ============================================================================

/**
 * Creates a new ReceiveOperation in init state
 */
export function createReceiveOperation(
  id: string,
  mintUrl: string,
  intent: UnitAmount,
  inputProofs: Proof[],
  source?: ReceiveOperationSource,
): InitReceiveOperation {
  const now = Date.now();
  const amount = normalizeUnitAmount(intent);
  return {
    id,
    state: 'init',
    mintUrl,
    unit: amount.unit,
    amount: amount.amount,
    inputProofs,
    source,
    createdAt: now,
    updatedAt: now,
  };
}

/** Keep spending keys private. Execution always reloads the durable request by ID. */
export function receiveStatus<T extends ReceiveOperation>(operation: T): T {
  const snapshot = {
    ...operation,
    inputProofs: operation.inputProofs.map(({ spend_info, ...proof }) => proof),
  };
  if (snapshot.state !== 'init') {
    snapshot.outputData = {
      keep: snapshot.outputData.keep.map(publicOutput),
      send: snapshot.outputData.send.map(publicOutput),
    };
  }
  return snapshot;
}

function publicOutput({ spendInfo, ...output }: SerializedOutput): SerializedOutput {
  return isBlsKeyset(output.blindedMessage.id) ? { ...output, blindingFactor: '' } : output;
}
