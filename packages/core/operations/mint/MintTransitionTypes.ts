import type { Amount, MintKeys, Proof } from '@cashu/cashu-ts';
import type { Counter } from '@core/models/Counter.ts';
import type { CoreProof } from '@core/types.ts';
import type { MintMethod, MintSubmission } from '@core/operations/mint/MintMethodHandler.ts';
import type {
  ExecutingMintOperation,
  MintOperationFailure,
  PendingMintOperation,
  MintOperation,
  FinalizedMintOperation,
  TerminalMintOperation,
} from '@core/operations/mint/MintOperation.ts';

interface MintAllocationInput {
  operationId: string;
  mintUrl: string;
  method: MintMethod;
  quoteId: string;
  unit: string;
  activeKeys: MintKeys;
  seed: Uint8Array;
  now: number;
}

export interface PrepareMintInput extends MintAllocationInput {
  amount: Amount;
}

export interface AdmitMintInput extends MintAllocationInput {
  /** Omission claims the full balance available in the authorizing transaction. */
  amount?: Amount;
}

export interface AdmitMintResult {
  operation: ExecutingMintOperation;
  submission: MintSubmission;
  counter?: Counter;
}

export interface BeginMintExecutionInput {
  operationId: string;
  now: number;
}

export interface ApplyMintResultInput {
  operation: ExecutingMintOperation;
  proofs: Proof[];
  now: number;
}

export type FailMintInput = { now: number } & (
  | { operation: PendingMintOperation; failure: MintOperationFailure }
  | { operation: ExecutingMintOperation; initialRejection: { code: string; reason: string } }
);

export interface PrepareMintResult {
  operation: PendingMintOperation;
  counter?: Counter;
  changed: boolean;
}
export interface BeginMintExecutionResult {
  operation: MintOperation;
  changed: boolean;
  /** Only a standalone operation may release the quote on confirmed retirement. */
  inactiveKeysetIds?: string[];
  /** A complete quote permits Restore only, regardless of current signing keys. */
  restoreOnly?: boolean;
}
export interface ApplyMintResult {
  operation: FinalizedMintOperation;
  inserted: CoreProof[];
  changed: boolean;
}
export interface FailMintResult {
  operation: ExecutingMintOperation | TerminalMintOperation;
  changed: boolean;
}
export interface DeferMintRecoveryInput {
  operation: ExecutingMintOperation;
  error?: string;
  now: number;
}
