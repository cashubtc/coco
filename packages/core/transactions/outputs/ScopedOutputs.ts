import {
  Amount,
  OutputData,
  classifyNutrootSpendInfo,
  isBlsKeyset,
  splitAmount,
  type MintKeys,
  type OutputDataCreator,
  type OutputDataLike,
} from '@cashu/cashu-ts';
import { normalizeUnit } from '@core/amounts.ts';
import type { Counter } from '@core/models/Counter.ts';
import { ProofValidationError } from '@core/models/Error.ts';
import { isEligibleOutputKeyset, type OutputKeysetPolicy } from '@core/proofs/KeysetSelection.ts';
import type { CounterRepository, KeysetRepository } from '@core/repositories';
import { normalizeMintUrl, serializeOutputData, type SerializedOutputData } from '@core/utils.ts';

/** The selected issuing keys changed between preflight and the allocation transaction. */
export class StaleOutputKeysetError extends ProofValidationError {
  constructor(keysetId: string) {
    super(`Active keyset ${keysetId} changed after preflight`);
    this.name = 'StaleOutputKeysetError';
  }
}

interface OutputKeysetInput {
  mintUrl: string;
  unit: string;
  activeKeys: MintKeys;
  policy: OutputKeysetPolicy;
}

export interface AllocateOutputsInput extends OutputKeysetInput {
  seed: Uint8Array;
  keepAmount: Amount;
  sendAmount: Amount;
  /** Increase deterministic send outputs to cover the fee charged when they are spent. */
  includeSendFees?: boolean;
  fixedSendOutputs?: readonly OutputDataLike[];
}

export interface AllocateOutputsResult {
  outputData: SerializedOutputData;
  counter?: Counter;
}

export interface AllocateBlankOutputsInput extends OutputKeysetInput {
  seed: Uint8Array;
  /** Maximum change value the blank outputs must be able to represent. */
  amount: Amount;
}

/** Output allocation within an existing transaction; never opens or commits a transaction. */
export interface ScopedOutputs {
  /** Preserve every previously consumed position, including positions without issued proofs. */
  advanceCounterToAtLeast(
    mintUrl: string,
    keysetId: string,
    nextCounter: number,
  ): Promise<Counter | undefined>;
  getCounter(mintUrl: string, keysetId: string): Promise<Counter | null>;
  assertActiveKeys(
    mintUrl: string,
    unit: string,
    activeKeys: MintKeys,
    policy: OutputKeysetPolicy,
  ): Promise<void>;
  /** Calculate the proof amount whose spendable value covers `amount` after input fees. */
  includeInputFees(input: OutputKeysetInput & { amount: Amount }): Promise<Amount>;
  /** The caller must persist the returned output plan in this same transaction. */
  allocate(input: AllocateOutputsInput): Promise<AllocateOutputsResult>;
  /** The caller must persist the returned NUT-08 plan in this same transaction. */
  allocateBlank(input: AllocateBlankOutputsInput): Promise<AllocateOutputsResult>;
}

/** Shared deterministic Output Allocation. The owning transition persists its plan in the same scope. */
export class RepositoryScopedOutputs implements ScopedOutputs {
  constructor(
    private readonly counters: CounterRepository,
    private readonly keysets: KeysetRepository,
    private readonly creator: OutputDataCreator = OutputData,
  ) {}

  async advanceCounterToAtLeast(
    mintUrl: string,
    keysetId: string,
    nextCounter: number,
  ): Promise<Counter | undefined> {
    mintUrl = normalizeMintUrl(mintUrl);
    if (!Number.isSafeInteger(nextCounter) || nextCounter < 0) {
      throw new ProofValidationError('Invalid restored output counter');
    }
    const current = (await this.counters.getCounter(mintUrl, keysetId))?.counter ?? 0;
    if (!Number.isSafeInteger(current) || current < 0) {
      throw new ProofValidationError('Invalid persisted output counter');
    }
    if (nextCounter <= current) return;
    await this.counters.setCounter(mintUrl, keysetId, nextCounter);
    return { mintUrl, keysetId, counter: nextCounter };
  }

  getCounter(mintUrl: string, keysetId: string): Promise<Counter | null> {
    return this.counters.getCounter(mintUrl, keysetId);
  }

  async assertActiveKeys(
    mintUrl: string,
    unit: string,
    activeKeys: MintKeys,
    policy: OutputKeysetPolicy,
  ): Promise<void> {
    await this.requireActiveKeyset({ mintUrl, unit, activeKeys, policy });
  }

  private async requireActiveKeyset({ mintUrl, unit, activeKeys, policy }: OutputKeysetInput) {
    mintUrl = normalizeMintUrl(mintUrl);
    unit = normalizeUnit(unit);
    const keyset = await this.keysets.getKeysetById(mintUrl, activeKeys.id);
    if (
      !keyset?.active ||
      keyset.id !== activeKeys.id ||
      !isEligibleOutputKeyset(mintUrl, unit, keyset, policy) ||
      activeKeys.unit !== unit ||
      !activeKeys.keys ||
      JSON.stringify(Object.entries(keyset.keypairs).sort()) !==
        JSON.stringify(Object.entries(activeKeys.keys).sort())
    ) {
      throw new StaleOutputKeysetError(activeKeys.id);
    }
    return keyset;
  }

  async includeInputFees(input: OutputKeysetInput & { amount: Amount }): Promise<Amount> {
    const keyset = await this.requireActiveKeyset(input);
    return includeProofFees(input.amount, input.activeKeys, keyset.feePpk);
  }

  async allocate(input: AllocateOutputsInput): Promise<AllocateOutputsResult> {
    const keyset = await this.requireActiveKeyset(input);
    if (input.includeSendFees && input.fixedSendOutputs) {
      throw new ProofValidationError(
        'Fee-inclusive allocation requires deterministic send outputs',
      );
    }
    let keepAmount = input.keepAmount;
    let sendAmount = input.sendAmount;
    if (input.includeSendFees && !sendAmount.isZero()) {
      sendAmount = includeProofFees(sendAmount, input.activeKeys, keyset.feePpk);
      const sendFee = sendAmount.subtract(input.sendAmount);
      if (keepAmount.lessThan(sendFee)) {
        throw new ProofValidationError('Keep amount is not sufficient to cover send output fees');
      }
      keepAmount = keepAmount.subtract(sendFee);
    }
    const current =
      (await this.counters.getCounter(input.mintUrl, input.activeKeys.id))?.counter ?? 0;
    const keep = keepAmount.isZero()
      ? []
      : this.creator.createDeterministicData(keepAmount, input.seed, current, input.activeKeys);
    const send = input.fixedSendOutputs
      ? [...input.fixedSendOutputs]
      : sendAmount.isZero()
        ? []
        : this.creator.createDeterministicData(
            sendAmount,
            input.seed,
            current + keep.length,
            input.activeKeys,
          );
    if (input.fixedSendOutputs && send.length === 0) {
      throw new ProofValidationError('Method preflight did not produce output data');
    }
    const positions = keep.length + (input.fixedSendOutputs ? 0 : send.length);
    const next = current + positions;
    if (!Number.isSafeInteger(next)) throw new ProofValidationError('Output counter exhausted');
    const counter =
      positions > 0
        ? { mintUrl: input.mintUrl, keysetId: input.activeKeys.id, counter: next }
        : undefined;
    const outputData = serializeAllocation(keep, send, keyset.id);
    if (counter) await this.counters.setCounter(counter.mintUrl, counter.keysetId, counter.counter);
    return { outputData, counter };
  }

  async allocateBlank(input: AllocateBlankOutputsInput): Promise<AllocateOutputsResult> {
    const keyset = await this.requireActiveKeyset(input);
    const value = input.amount.toBigInt();
    const positions = value === 0n ? 0 : Math.max((value - 1n).toString(2).length, 1);
    if (positions === 0) {
      return { outputData: serializeOutputData({ keep: [], send: [] }) };
    }
    const current =
      (await this.counters.getCounter(input.mintUrl, input.activeKeys.id))?.counter ?? 0;
    const keep = Array.from({ length: positions }, (_, index) =>
      this.creator.createSingleDeterministicData(
        0,
        input.seed,
        current + index,
        input.activeKeys.id,
      ),
    );
    const next = current + positions;
    if (!Number.isSafeInteger(next)) throw new ProofValidationError('Output counter exhausted');
    const counter = {
      mintUrl: input.mintUrl,
      keysetId: input.activeKeys.id,
      counter: next,
    };
    const outputData = serializeAllocation(keep, [], keyset.id);
    await this.counters.setCounter(counter.mintUrl, counter.keysetId, counter.counter);
    return { outputData, counter };
  }
}

function serializeAllocation(
  keep: OutputDataLike[],
  send: OutputDataLike[],
  keysetId: string,
): SerializedOutputData {
  const plan = serializeOutputData({ keep, send });
  for (const output of [...plan.keep, ...plan.send]) {
    if (output.blindedMessage.id !== keysetId)
      throw new ProofValidationError('Output does not match the authorized keyset');
    if (
      isBlsKeyset(output.blindedMessage.id) &&
      classifyNutrootSpendInfo({ spend_info: output.spendInfo }) === 'none'
    ) {
      throw new ProofValidationError('Missing spending information for v3 output');
    }
  }
  return plan;
}

function includeProofFees(amount: Amount, activeKeys: MintKeys, feePpk: number): Amount {
  if (!Number.isSafeInteger(feePpk) || feePpk < 0) {
    throw new ProofValidationError(`Invalid input fee for keyset ${activeKeys.id}`);
  }
  const denominations = splitAmount(amount, activeKeys.keys);
  let fee = feeForProofCount(denominations.length, feePpk);
  let feeDenominations = splitAmount(fee, activeKeys.keys);
  while (true) {
    const nextFee = feeForProofCount(denominations.length + feeDenominations.length, feePpk);
    if (!nextFee.greaterThan(fee)) return amount.add(fee);
    // The number of denominations is not monotonic as the fee increases. Advancing one unit at a
    // time finds the smallest stable fee instead of skipping a valid lower fixed point.
    fee = fee.add(1);
    feeDenominations = splitAmount(fee, activeKeys.keys);
  }
}

function feeForProofCount(count: number, feePpk: number): Amount {
  return Amount.from((BigInt(count) * BigInt(feePpk) + 999n) / 1000n);
}
