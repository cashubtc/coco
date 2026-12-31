import type { MintQuote } from '../../models/MintQuote.ts';
import type { MintKeys } from '@cashu/cashu-ts';
import type { CoreProof } from '../../types.ts';
import type { MintSwapOperation, OrdinaryChildAuthority } from './MintSwapOperation.ts';
import type { MeltQuoteRef, MintQuoteRef } from '../../models/QuoteIdentity.ts';
import type { ExecutingMeltOperation } from '../melt/MeltOperation.ts';
import type { ExecutingMintOperation } from '../mint/MintOperation.ts';
import type {
  ApplyMeltPaidResultInput,
  MeltNonPaymentEvidence,
} from '../melt/MeltTransitionTypes.ts';

/** Every `now` transition input in this module is a local Unix timestamp in milliseconds. */

export interface PrepareMintSwapInput {
  id: string;
  sourceKeys: MintKeys;
  destinationKeys: MintKeys;
  seed: Uint8Array;
  now: number;
}

export type BeginMintSwapSourceInput = Omit<PrepareMintSwapInput, 'seed'>;

export interface BeginMintSwapSourceResult {
  operation: MintSwapOperation;
  source?: ExecutingMeltOperation;
  inputProofs: CoreProof[];
  changed: boolean;
}

export interface ApplyMintSwapSourceInput {
  id: string;
  now: number;
  paid?: ApplyMeltPaidResultInput;
  nonPayment?: MeltNonPaymentEvidence;
}

export interface BeginMintSwapDestinationResult {
  completedQuote?: MintQuote<'bolt11'>;
  operation: MintSwapOperation;
  destination?: ExecutingMintOperation;
  changed: boolean;
}

/** An operation ID matches a parent's child; a quote reference matches its quote. */
export interface AssertOrdinaryChildWorkInput {
  kind: 'mint' | 'melt';
  target: string | MintQuoteRef | MeltQuoteRef;
  authority: OrdinaryChildAuthority;
}
