import { Amount, CTSError, type Proof } from '@cashu/cashu-ts';
import { bytesToHex } from '@noble/curves/utils.js';
import type { EventBus } from '../../events/EventBus.ts';
import type { CoreEvents } from '../../events/types.ts';
import { restoreOutputProofs } from '../../infra/ProofRestore.ts';
import type { Logger } from '../../logging/Logger.ts';
import {
  BatchMintAdmissionError,
  HttpResponseError,
  MintOperationError,
  MintQuoteKeyError,
  MintQuoteValidationError,
  NetworkError,
  UnknownMintError,
} from '../../models/Error.ts';
import type { QuoteIdentity } from '../../models/QuoteIdentity.ts';
import {
  assertUniformMintOutputKeysets,
  hasV3MintOutputs,
  mintOutputPolicy,
  selectActiveOutputKeyset,
} from '../../proofs/KeysetSelection.ts';
import type { QuoteLifecycle } from '../../quotes/QuoteLifecycle.ts';
import type { ProofRepository } from '../../repositories/index.ts';
import type { KeyRingService } from '../../services/KeyRingService.ts';
import type { MintService } from '../../services/MintService.ts';
import type { WalletService } from '../../services/WalletService.ts';
import type { CoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import {
  deserializeOutputData,
  generateSubId,
  getSecretsFromSerializedOutputData,
  normalizeMintUrl,
} from '../../utils.ts';
import { MintScopedLock, mintSettlementLockKey } from '../MintScopedLock.ts';
import { OperationIdLock } from '../OperationIdLock.ts';
import { checkMintQuoteForAdmission, type MintQuoteCheck } from '../mint/MintQuoteAdmission.ts';
import type { MintMethod } from '../mint/MintMethodHandler.ts';
import { assertOrdinaryChildWork } from '../mintSwap/MintSwapTransitions.ts';
import type { BatchMintOperation, ExecutingBatchMintOperation } from './BatchMintOperation.ts';
import type { BatchMintOperationRepository } from './BatchMintOperationRepository.ts';
import type { AdmitBatchMintResult } from './BatchMintTransitionTypes.ts';
import {
  admitBatchMint,
  applyBatchMintResult,
  authorizeBatchMintRecovery,
  deferBatchMintRecovery,
  failBatchMint,
} from './BatchMintTransitions.ts';

const BUILT_IN_METHODS = new Set<MintMethod>(['bolt11', 'bolt12', 'onchain']);

/** Definitive rejection of the initial submission only; replay errors cannot exclude prior issuance. */
const DEFINITIVE_REJECTION_CODES = new Set([
  11005, 11006, 11008, 11009, 11010, 11012, 11014, 11015, 11016, 11017, 12001, 12002, 12003, 20001,
  20003, 20007, 20008, 20009,
]);

/**
 * Replay responses that order Restore after issuance/deduplication. Includes legacy outputs-signed
 * (10002), current outputs-signed (11003), quote-issued (20002), and CDK's duplicate-output mapping
 * (20006). The mint must serialize competing exact requests and expose signatures when rejecting
 * their replay; empty Restore is terminal only under this assumption (ADR-0016).
 */
const RESTORE_AFTER_REPLAY_CODES = new Set([10002, 11003, 20002, 20006]);

/**
 * Whether a failed submission shows the mint cannot batch this request at all: `11017` (batch too
 * large), an unsupported endpoint, or a response that cannot be read as a batch mint result.
 * Network, authentication, rate-limit and server failures, and other NUT codes, are not evidence.
 * This classification is independent of whether the outcome is definitive.
 */
function isBatchMintIncompatibility(error: unknown): boolean {
  // MintOperationError extends HttpResponseError, so NUT codes are classified first.
  if (error instanceof MintOperationError) return error.code === 11017;
  if (error instanceof NetworkError) return false;
  if (error instanceof HttpResponseError)
    return (
      (error.status >= 200 && error.status < 300) ||
      error.status === 404 ||
      error.status === 405 ||
      error.status === 501
    );
  // cashu-ts rejects an unreadable success response (missing or mismatched signatures) this way.
  return error instanceof CTSError;
}

export interface ExecuteBatchMintInput {
  mintUrl: string;
  method: MintMethod;
  /** Exact request order. Omit `amount` to claim a member's full available amount. */
  members: Array<{ quoteId: string; amount?: Amount }>;
}

export interface BatchMintOperationServiceDependencies {
  transactionRunner: CoreTransactionRunner;
  batchMintQueries: Pick<BatchMintOperationRepository, 'getById' | 'listByQuote' | 'listInFlight'>;
  proofQueries: Pick<ProofRepository, 'getProofsBySecrets'>;
  quoteLifecycle: Pick<QuoteLifecycle, 'mintQuoteFreshness'>;
  mintService: Pick<
    MintService,
    'isTrustedMint' | 'getNut29BatchMintLimit' | 'refreshAndCommitIfStale'
  >;
  walletService: Pick<WalletService, 'getWallet'>;
  keyRingService: Pick<KeyRingService, 'getMintQuoteKeyPair'>;
  loadSeed: () => Promise<Uint8Array>;
  eventBus: EventBus<CoreEvents>;
  logger?: Logger;
  /** Shared with Mint so same-mint preparation, including the metadata refresh, stays serialized. */
  mintScopedLock?: MintScopedLock;
  operationIdLock?: OperationIdLock;
}

/** The processor can retry the other members separately, without retrying this failed poll. */
export class DeferredMintQuoteClaim extends Error {
  constructor(
    readonly quoteId: string,
    cause: unknown,
  ) {
    super(`Could not verify mint quote ${quoteId}`, { cause });
  }
}

/**
 * Coordinates Batch Mint Operations: one atomic NUT-29 issuance for an exact ordered group of
 * Mint Quotes. Admission commits the complete request as `executing`; submission and recovery
 * only ever send that persisted request, and never fall back to standalone Mint Operations.
 */
export class BatchMintOperationService {
  private readonly mintScopedLock: MintScopedLock;
  private readonly operationIdLock: OperationIdLock;
  private recoveryInProgress = false;
  /** Mint-and-method groups whose batch endpoint proved incompatible during this Coco Session. */
  private readonly unavailableMethodsByMint = new Map<string, Set<MintMethod>>();

  constructor(private readonly dependencies: BatchMintOperationServiceDependencies) {
    this.mintScopedLock = dependencies.mintScopedLock ?? new MintScopedLock();
    this.operationIdLock = dependencies.operationIdLock ?? new OperationIdLock();
  }

  /**
   * Admit, prepare and submit one exact NUT-29 request. Quote checks can update accounting, but
   * failed admission leaves no reservation or allocation. An ambiguous outcome stays `executing`.
   */
  async execute(
    input: ExecuteBatchMintInput,
    automaticChecks?: ReadonlyMap<string, MintQuoteCheck>,
  ): Promise<BatchMintOperation> {
    const mintUrl = normalizeMintUrl(input.mintUrl);
    const { method, members } = input;
    if (members.length < 2)
      throw new BatchMintAdmissionError(
        'too_few_members',
        'A Batch Mint Operation needs at least 2 members',
      );
    if (new Set(members.map((member) => member.quoteId)).size !== members.length)
      throw new BatchMintAdmissionError('duplicate_member', 'Batch Mint members must be unique');
    if (!BUILT_IN_METHODS.has(method))
      throw new BatchMintAdmissionError(
        'unsupported_method',
        `Batch minting does not support method ${method}`,
      );
    if (!(await this.dependencies.mintService.isTrustedMint(mintUrl)))
      throw new UnknownMintError(`Mint ${mintUrl} is not trusted`);
    const limit = await this.dependencies.mintService.getNut29BatchMintLimit(mintUrl, method);
    // A malformed or single-quote `max_batch_size` admits no batch, which is not a size problem.
    if (limit < 2)
      throw new BatchMintAdmissionError(
        'unsupported_method',
        limit === 0
          ? `Mint ${mintUrl} does not advertise NUT-29 batch minting for ${method}`
          : `Mint ${mintUrl} advertises no usable NUT-29 batch size for ${method}`,
      );
    if (members.length > limit)
      throw new BatchMintAdmissionError(
        'batch_too_large',
        `Batch of ${members.length} exceeds the NUT-29 limit of ${limit} for ${method}`,
      );

    const operationId = generateSubId();
    const releaseOperation = await this.operationIdLock.acquire(operationId);
    try {
      const admitted = await this.admit(operationId, mintUrl, input, automaticChecks);
      // Listeners can start another claim as soon as they see this admission.
      if (admitted.counter) this.dependencies.eventBus.emit('counter:updated', admitted.counter);
      this.dependencies.eventBus.emit('batch-mint-op:executing', {
        mintUrl,
        operationId,
        operation: admitted.operation,
      });
      return await this.submit(admitted.submission, 'initial');
    } finally {
      releaseOperation();
    }
  }

  async getOperation(id: string): Promise<BatchMintOperation | null> {
    return this.dependencies.batchMintQueries.getById(id);
  }

  async listByQuote(identity: QuoteIdentity): Promise<BatchMintOperation[]> {
    return this.dependencies.batchMintQueries.listByQuote({
      mintUrl: normalizeMintUrl(identity.mintUrl),
      quoteId: identity.quoteId,
    });
  }

  async listInFlight(): Promise<BatchMintOperation[]> {
    return this.dependencies.batchMintQueries.listInFlight();
  }

  /**
   * @internal Whether automatic claiming should claim this mint and method through standalone Mint
   * Operations for the rest of the Coco Session, after a submission showed incompatibility. The
   * marker is never persisted and is separate from the NUT-29 quote-check marker; explicit
   * `execute` calls ignore it.
   */
  isBatchMintUnavailable(mintUrl: string, method: MintMethod): boolean {
    return this.unavailableMethodsByMint.get(normalizeMintUrl(mintUrl))?.has(method) === true;
  }

  private markBatchMintUnavailable(mintUrl: string, method: MintMethod, error: unknown): void {
    const methods = this.unavailableMethodsByMint.get(mintUrl) ?? new Set<MintMethod>();
    if (methods.has(method)) return;
    methods.add(method);
    this.unavailableMethodsByMint.set(mintUrl, methods);
    this.dependencies.logger?.warn('Disabling automatic batch minting for the Coco Session', {
      mintUrl,
      method,
      error: message(error),
    });
  }

  /**
   * Recover every `executing` operation not currently held by this session. Returns without work
   * while an earlier recovery run is still in progress.
   */
  async recoverInFlight(): Promise<void> {
    if (this.recoveryInProgress) return;
    this.recoveryInProgress = true;
    try {
      for (const operation of await this.dependencies.batchMintQueries.listInFlight()) {
        if (this.operationIdLock.isLocked(operation.id)) continue;
        try {
          await this.recover(operation.id);
        } catch (error) {
          this.dependencies.logger?.error('Error recovering Batch Mint Operation', {
            operationId: operation.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.recoveryInProgress = false;
    }
  }

  /**
   * Recover from saved proofs or replay the Exact Operation Request. Ambiguous replay outcomes
   * stop this run. Only an issuance-related rejection triggers Restore; quote checks cannot prove
   * which outputs were issued and are not part of recovery.
   */
  async recover(operationId: string): Promise<BatchMintOperation> {
    const release = await this.operationIdLock.acquire(operationId);
    try {
      const current = await this.dependencies.batchMintQueries.getById(operationId);
      if (!current) throw new Error(`Batch Mint Operation ${operationId} not found`);
      if (current.state !== 'executing') return current;

      const saved = await this.hasSavedOutputs(current);
      if (!saved && !(await this.dependencies.mintService.isTrustedMint(current.mintUrl))) {
        this.dependencies.logger?.warn('Mint is not trusted, skipping Batch Mint recovery', {
          operationId,
          mintUrl: current.mintUrl,
        });
        return current;
      }

      const authorized = await this.dependencies.transactionRunner.run((tx) =>
        tx.perform(authorizeBatchMintRecovery, { operation: current, saved }),
      );
      if (!authorized) return current;
      if (saved) return await this.settle(current, []);
      return await this.submit(current, 'recovery');
    } finally {
      release();
    }
  }

  private async admit(
    operationId: string,
    mintUrl: string,
    input: ExecuteBatchMintInput,
    automaticChecks?: ReadonlyMap<string, MintQuoteCheck>,
  ): Promise<AdmitBatchMintResult> {
    const { method } = input;
    // Read one snapshot before any quote poll or wait on a mint lock. Admission rechecks it.
    const snapshot = await this.dependencies.transactionRunner.run(async (tx) => {
      await tx.mintMetadata.assertTrusted(mintUrl);
      const members = [];
      for (const { quoteId } of input.members) {
        await tx.perform(assertOrdinaryChildWork, {
          kind: 'mint',
          target: { mintUrl, method, quoteId },
          authority: 'resolve',
        });
        const quote = await tx.mintQuotes.getMintQuoteById({ mintUrl, quoteId });
        if (!quote)
          throw new BatchMintAdmissionError(
            'quote_missing',
            `Mint quote ${quoteId} was not found for ${method}`,
            quoteId,
          );
        const facts =
          quote.reusable && quote.method === method && !automaticChecks?.has(quoteId)
            ? await tx.mintQuoteClaims.getFacts(quote)
            : undefined;
        members.push({ quote, facts });
      }
      return members;
    });
    const { mintQuoteFreshness } = this.dependencies.quoteLifecycle;
    const checks = new Map(automaticChecks);
    for (const { quote, facts } of snapshot) {
      if (!facts) continue;
      const check = await checkMintQuoteForAdmission(mintQuoteFreshness, quote, facts);
      if (check) checks.set(quote.quoteId, check);
    }
    const quotes = snapshot.map((member) => member.quote);
    const unit = quotes[0]!.unit;
    let release = await this.mintScopedLock.acquire(mintUrl);
    try {
      const metadata = await this.dependencies.mintService.refreshAndCommitIfStale(mintUrl);
      const activeKeys = selectActiveOutputKeyset(
        mintUrl,
        unit,
        metadata.keysets,
        mintOutputPolicy(quotes),
      );
      const seed = await this.dependencies.loadSeed();
      // Renew only members that expired while checking the others or unlocking. Bound this to one pass.
      const expired = () =>
        [...checks.values()].filter(({ quote }) => !mintQuoteFreshness.isFresh(quote));
      const stale = expired();
      if (stale.length) {
        release();
        for (const check of stale) {
          const { quoteId } = check.quote;
          try {
            checks.set(quoteId, {
              ...check,
              quote: await mintQuoteFreshness.ensureFresh(check.quote),
            });
          } catch (error) {
            if (automaticChecks) throw new DeferredMintQuoteClaim(quoteId, error);
            throw error;
          }
        }
        release = await this.mintScopedLock.acquire(mintUrl);
        const [stillExpired] = expired();
        if (stillExpired) {
          const error = new MintQuoteValidationError(
            'Mint quote checks expired during preparation',
          );
          if (automaticChecks) throw new DeferredMintQuoteClaim(stillExpired.quote.quoteId, error);
          throw error;
        }
      }
      const now = Date.now();
      return await this.dependencies.transactionRunner.run((tx) =>
        tx.perform(admitBatchMint, {
          operationId,
          mintUrl,
          method,
          unit,
          members: input.members,
          checks,
          activeKeys,
          seed,
          now,
        }),
      );
    } finally {
      release();
    }
  }

  /** Send exactly the persisted request through cashu-ts and settle its outcome. */
  private async submit(
    operation: ExecutingBatchMintOperation,
    context: 'initial' | 'recovery',
  ): Promise<BatchMintOperation> {
    let proofs: Proof[];
    let submitted = false;
    try {
      assertUniformMintOutputKeysets(operation.outputData, mintOutputPolicy(operation.members));
      const entries = batchMintEntries(operation);
      const wallet = await this.dependencies.walletService.getWallet(
        operation.mintUrl,
        operation.unit,
      );
      const outputs = deserializeOutputData(operation.outputData).keep;
      const privkeys = await this.loadQuoteKeys(operation);
      const preview = await wallet.prepareBatchMint(
        operation.method,
        entries,
        {
          keysetId: outputs[0]!.blindedMessage.id,
          ...(privkeys.length ? { privkey: privkeys } : {}),
        },
        { type: 'custom', data: outputs },
      );
      const persistedOutputs = operation.outputData.keep;
      if (
        preview.outputData.length !== persistedOutputs.length ||
        preview.outputData.some(({ blindedMessage }, index) => {
          const saved = persistedOutputs[index]!.blindedMessage;
          return (
            blindedMessage.B_ !== saved.B_ ||
            blindedMessage.id !== saved.id ||
            !blindedMessage.amount.equals(saved.amount)
          );
        })
      )
        throw new Error('Prepared Batch Mint outputs differ from the persisted request');
      submitted = true;
      proofs = await wallet.completeBatchMint(preview);
    } catch (error) {
      // Before the initial dispatch we know this request never reached the mint.
      if (!submitted && context === 'initial') return this.fail(operation, message(error));
      if (submitted && isBatchMintIncompatibility(error))
        this.markBatchMintUnavailable(operation.mintUrl, operation.method, error);
      if (submitted && error instanceof MintOperationError) {
        if (context === 'initial' && DEFINITIVE_REJECTION_CODES.has(error.code))
          return this.fail(operation, error.message, String(error.code));
        if (context === 'recovery' && RESTORE_AFTER_REPLAY_CODES.has(error.code))
          return this.restoreRejectedReplay(operation, error);
      }
      return this.defer(operation, message(error));
    }
    return this.settle(operation, proofs);
  }

  private async loadQuoteKeys(operation: ExecutingBatchMintOperation): Promise<string[]> {
    const privkeys: string[] = [];
    for (const { pubkey, quoteId } of operation.members) {
      if (!pubkey) continue;
      const key = await this.dependencies.keyRingService.getMintQuoteKeyPair(pubkey);
      if (!key) throw new MintQuoteKeyError(`Missing NUT-20 mint quote key for quote ${quoteId}`);
      privkeys.push(bytesToHex(key.secretKey));
    }
    return privkeys;
  }

  /** Finalize from candidate proofs; an incomplete or invalid set leaves the operation executing. */
  private async settle(
    operation: ExecutingBatchMintOperation,
    proofs: Proof[],
  ): Promise<BatchMintOperation> {
    let result;
    try {
      const now = Date.now();
      result = await this.mintScopedLock.run(mintSettlementLockKey(operation), async () => {
        const result = await this.dependencies.transactionRunner.run((tx) =>
          tx.perform(applyBatchMintResult, { operation, proofs, now }),
        );
        if (result.changed) this.invalidateQuotes(operation);
        return result;
      });
    } catch (error) {
      return this.defer(operation, message(error));
    }
    if (result.changed) {
      for (const keysetId of new Set(result.proofs.map((proof) => proof.id))) {
        this.dependencies.eventBus.emit('proofs:saved', {
          mintUrl: operation.mintUrl,
          keysetId,
          proofs: result.proofs.filter((proof) => proof.id === keysetId),
        });
      }
      this.dependencies.eventBus.emit('batch-mint-op:finalized', {
        mintUrl: operation.mintUrl,
        operationId: operation.id,
        operation: result.operation,
      });
    }
    return result.operation;
  }

  private invalidateQuotes({ mintUrl, method, members }: ExecutingBatchMintOperation): void {
    if (method === 'bolt11') return;
    for (const { quoteId } of members)
      this.dependencies.quoteLifecycle.mintQuoteFreshness.invalidate({ mintUrl, quoteId });
  }

  private async fail(
    operation: ExecutingBatchMintOperation,
    reason: string,
    code?: string,
  ): Promise<BatchMintOperation> {
    const now = Date.now();
    const result = await this.mintScopedLock.run(mintSettlementLockKey(operation), async () => {
      const result = await this.dependencies.transactionRunner.run((tx) =>
        tx.perform(failBatchMint, {
          operation,
          failure: { reason, ...(code ? { code } : {}), observedAt: now },
          now,
        }),
      );
      if (result.changed) this.invalidateQuotes(operation);
      return result;
    });
    if (result.changed && result.operation.state === 'failed')
      this.dependencies.eventBus.emit('batch-mint-op:failed', {
        mintUrl: operation.mintUrl,
        operationId: operation.id,
        operation: result.operation,
      });
    return result.operation;
  }

  private async defer(
    operation: ExecutingBatchMintOperation,
    error: string,
  ): Promise<BatchMintOperation> {
    this.dependencies.logger?.warn('Batch Mint Operation outcome is unresolved', {
      operationId: operation.id,
      error,
    });
    const now = Date.now();
    await this.dependencies.transactionRunner.run((tx) =>
      tx.perform(deferBatchMintRecovery, { operation, error, now }),
    );
    return (await this.dependencies.batchMintQueries.getById(operation.id)) ?? operation;
  }

  /** Restore only after a replay response covered by ADR-0016's issuance ordering assumption. */
  private async restoreRejectedReplay(
    operation: ExecutingBatchMintOperation,
    rejection: MintOperationError,
  ): Promise<BatchMintOperation> {
    let restored: Proof[];
    try {
      restored = await this.restoreOutputs(operation);
    } catch (error) {
      return this.defer(operation, `Restore unresolved after replay rejection: ${message(error)}`);
    }
    if (restored.length > 0) return this.settle(operation, restored);
    return this.fail(
      operation,
      `Replay rejected and Restore returned no signatures: ${rejection.message}`,
      String(rejection.code),
    );
  }

  private async restoreOutputs(operation: BatchMintOperation): Promise<Proof[]> {
    const metadata = await this.dependencies.mintService.refreshAndCommitIfStale(operation.mintUrl);
    const wallet = await this.dependencies.walletService.getWallet(
      operation.mintUrl,
      operation.unit,
    );
    return restoreOutputProofs(wallet, metadata.keysets, operation.unit, operation.outputData, {
      requireComplete: true,
    });
  }

  private async hasSavedOutputs(operation: BatchMintOperation): Promise<boolean> {
    const secrets = getSecretsFromSerializedOutputData(operation.outputData).keepSecrets;
    if (secrets.length === 0) return false;
    const saved = await this.dependencies.proofQueries.getProofsBySecrets(
      operation.mintUrl,
      secrets,
    );
    return saved.length === secrets.length;
  }
}

/**
 * Supply both counters so cashu-ts never refreshes the quotes before signing. Only issued
 * enters the v3 transcript. For the SDK balance check, expose exactly the authorized draw
 * above that position. This lower bound on paid value is never recorded as a Quote Observation.
 */
function batchMintEntries(operation: ExecutingBatchMintOperation) {
  const v3 = hasV3MintOutputs(operation.outputData);
  return operation.members.map(({ quoteId, amount, pubkey, startingAmountIssued }) => {
    if (v3 && startingAmountIssued == null)
      throw new MintQuoteValidationError('Missing v3 Batch Mint starting issued amount');
    const issued = startingAmountIssued ?? Amount.zero();
    return {
      amount,
      quote: {
        quote: quoteId,
        unit: operation.unit,
        amount_paid: v3 ? issued.add(amount) : Amount.zero(),
        amount_issued: issued,
        ...(pubkey ? { pubkey } : {}),
      },
    };
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
