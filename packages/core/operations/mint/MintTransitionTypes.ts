import type { Amount, MintKeys, Proof } from '@cashu/cashu-ts';
import type { MintQuote } from '@core/models/MintQuote.ts';
import type { Counter } from '@core/models/Counter.ts';
import type { CoreProof } from '@core/types.ts';
import type { MintMethod } from '@core/operations/mint/MintMethodHandler.ts';
import type {
  ExecutingMintOperation,
  MintOperationFailure,
  PendingMintOperation,
  MintOperation,
  FinalizedMintOperation,
  TerminalMintOperation,
} from '@core/operations/mint/MintOperation.ts';

export interface PrepareMintInput {
  operationId: string;
  mintUrl: string;
  method: MintMethod;
  quoteId: string;
  amount: Amount;
  unit: string;
  activeKeys: MintKeys;
  seed: Uint8Array;
  now: number;
}

export interface BeginMintExecutionInput {
  /** Local issuance before the v3 quote check, revalidated when reserving. */
  finalizedBeforeCheck?: Amount;
  operationId: string;
  now: number;
}

export interface ApplyMintResultInput {
  operation: ExecutingMintOperation;
  proofs: Proof[];
  now: number;
}

export type FailMintInput = {
  failure: MintOperationFailure;
  now: number;
} & (
  | { expectedState: 'pending'; operationId: string }
  | { expectedState: 'executing'; operation: ExecutingMintOperation }
);

export interface PrepareMintResult {
  operation: PendingMintOperation;
  counter?: Counter;
  changed: boolean;
}
export interface BeginMintExecutionResult {
  /** Reuse the canonical quote that supplied this draw's signing position. */
  submissionQuote?: MintQuote<'bolt12' | 'onchain'>;
  operation: MintOperation;
  changed: boolean;
  /** Only a standalone operation may release the quote on confirmed retirement. */
  inactiveKeysetIds?: string[];
  /** A complete quote permits Restore only, regardless of current signing keys. */
  restoreOnly?: boolean;
}
export interface ApplyMintResult {
  operation: FinalizedMintOperation;
  proofs: CoreProof[];
  changed: boolean;
}
export interface FailMintResult {
  operation: TerminalMintOperation;
  changed: boolean;
}
export interface DeferMintRecoveryInput {
  operation: ExecutingMintOperation;
  error?: string;
  now: number;
}
