import { Amount, type Proof } from '@cashu/cashu-ts';
import { allowsOrdinaryWork } from '../mintSwap/MintSwapOperation.ts';
import { assertOrdinaryChildWork } from '../mintSwap/MintSwapTransitions.ts';
import type { MintOperationRepository, ProofRepository } from '../../repositories';
import type {
  ExecutingMintOperation,
  FailedMintOperation,
  FinalizedMintOperation,
  InitMintOperation,
  MintOperation,
  PendingMintOperation,
  PendingOrLaterOperation,
} from './MintOperation';
import {
  isDefinitiveKeysetRejection,
  getOutputProofSecrets,
  isTerminalOperation,
} from './MintOperation';
import type { MintExecutionResult, PendingMintCheckResult } from './MintMethodHandler';
import type { MintService } from '../../services/MintService';
import type { WalletService } from '../../services/WalletService';
import type { EventBus } from '../../events/EventBus';
import type { CoreEvents } from '../../events/types';
import type { Logger } from '../../logging/Logger';
import { generateSubId, normalizeMintUrl } from '../../utils';
import { MintOperationError, OperationInProgressError, UnknownMintError } from '../../models/Error';
import type { MintAdapter } from '../../infra';
import type { MintHandlerProvider } from '../../infra/handlers/mint';
import { MintScopedLock } from '../MintScopedLock';
import { OperationIdLock } from '../OperationIdLock';
import type { MintQuote } from '../../models/MintQuote';
import { assessMintQuoteClaimability } from '../../models/MintQuoteClaimability.ts';
import type { MintQuoteRef } from '../../models/QuoteIdentity';
import type { QuoteLifecycle } from '../../quotes/QuoteLifecycle';
import type { MintQuoteClaimFacts } from '../../transactions/mintQuoteClaims/ScopedMintQuoteClaims.ts';
import type { CoreTransaction, CoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import {
  adoptLegacyMint,
  prepareMint,
  beginMintExecution,
  applyMintResult,
  failMint,
  cleanupMintInit,
  deferMintRecovery,
} from './MintTransitions.ts';
import { checkMintQuoteRemainder, type MintQuoteCheck } from './MintQuoteAdmission.ts';
import type { ApplyMintResult, PrepareMintResult } from './MintTransitionTypes.ts';
import {
  assertUniformMintOutputKeysets,
  mintOutputPolicy,
  selectActiveOutputKeyset,
} from '../../proofs/KeysetSelection.ts';
import { restoreOutputProofs } from '../../infra/ProofRestore.ts';

export interface AvailableMintClaim extends MintQuoteRef {
  kind: 'available';
  unit: string;
  amount: Amount;
  check: MintQuoteCheck;
  evidence: string;
}

export type MintQuoteClaim =
  | AvailableMintClaim
  | { kind: 'pending'; id: string }
  | { kind: 'legacy'; ref: MintQuoteRef };

/**
 * MintOperationService orchestrates mint quote redemption as a crash-safe saga.
 */
export class MintOperationService {
  private readonly operationIdLock: OperationIdLock;
  private recoveryLock: Promise<void> | null = null;
  private readonly mintScopedLock: MintScopedLock;

  constructor(
    private readonly dependencies: {
      handlerProvider: MintHandlerProvider;
      mintOperationQueries: Pick<
        MintOperationRepository,
        'getById' | 'getByMintUrl' | 'getByState' | 'getPending'
      >;
      proofQueries: Pick<ProofRepository, 'getProofsBySecrets'>;
      transactionRunner: CoreTransactionRunner;
      loadSeed: () => Promise<Uint8Array>;
      quoteLifecycle: Pick<
        QuoteLifecycle,
        | 'requireMintQuoteRefForPrepare'
        | 'getMintQuote'
        | 'ensureMintQuoteRecordForOperation'
        | 'refreshMintQuoteForClaim'
        | 'recordMintQuoteSnapshot'
      >;
      mintService: Pick<
        MintService,
        'isTrustedMint' | 'assertMethodUnitSupported' | 'refreshAndCommitIfStale'
      >;
      walletService: Pick<WalletService, 'getWallet'>;
      mintAdapter: MintAdapter;
      eventBus: EventBus<CoreEvents>;
      logger?: Logger;
      mintScopedLock?: MintScopedLock;
      operationIdLock?: OperationIdLock;
    },
  ) {
    this.operationIdLock = dependencies.operationIdLock ?? new OperationIdLock();
    this.mintScopedLock = dependencies.mintScopedLock ?? new MintScopedLock();
  }

  private async acquireOperationLock(operationId: string): Promise<() => void> {
    return this.operationIdLock.acquire(operationId);
  }

  private async acquireOperationLockAfterWait(operationId: string): Promise<() => void> {
    while (true) {
      try {
        return await this.acquireOperationLock(operationId);
      } catch (error) {
        if (!(error instanceof OperationInProgressError)) throw error;
        await this.operationIdLock.waitForUnlock(operationId);
      }
    }
  }

  /**
   * Whether ordinary background work may resolve this operation or quote: true unless an active
   * Mint Swap coordinates it. Reads remain unrestricted.
   */
  async canResolve(target: string | MintQuoteRef): Promise<boolean> {
    return this.dependencies.transactionRunner.run(async (tx) =>
      allowsOrdinaryWork(
        typeof target === 'string'
          ? await tx.mintSwapOperations.getByChild('mint', target)
          : await tx.mintSwapOperations.getByQuote('mint', target),
        'resolve',
      ),
    );
  }

  /** Issuance only adds value to this Wallet, so every Mint command uses resolve authority. */
  private runChecked<T>(
    target: string | MintQuoteRef,
    work: (tx: CoreTransaction) => Promise<T>,
  ): Promise<T> {
    return this.dependencies.transactionRunner.run(async (tx) => {
      await tx.perform(assertOrdinaryChildWork, { kind: 'mint', target, authority: 'resolve' });
      return work(tx);
    });
  }

  /** Reject commands for children and quotes of an active Mint Swap before they wait on locks. */
  private async assertCanResolve(target: string | MintQuoteRef): Promise<void> {
    await this.dependencies.transactionRunner.run((tx) =>
      tx.perform(assertOrdinaryChildWork, { kind: 'mint', target, authority: 'resolve' }),
    );
  }

  isOperationLocked(operationId: string): boolean {
    return this.operationIdLock.isLocked(operationId);
  }

  isRecoveryInProgress(): boolean {
    return this.recoveryLock !== null;
  }

  async prepare(
    quoteRef: MintQuoteRef,
    requestedAmount: Amount,
    checked?: MintQuoteCheck,
  ): Promise<PendingMintOperation> {
    await this.assertCanResolve(quoteRef);
    const quote = await this.dependencies.quoteLifecycle.requireMintQuoteRefForPrepare(quoteRef);
    let check = checked;
    if (quote.reusable && !check) {
      const facts = await this.runChecked(quote, async (tx) => {
        await tx.mintMetadata.assertTrusted(quote.mintUrl);
        return tx.mintQuoteClaims.getFacts(quote);
      });
      check = await checkMintQuoteRemainder(this.dependencies.quoteLifecycle, quote, facts);
    }
    // Serializes same-mint preparation, including the metadata refresh. Not required for correctness.
    const releaseMintLock = await this.mintScopedLock.acquire(quote.mintUrl);
    let result: PrepareMintResult;
    try {
      const amount = Amount.from(requestedAmount);
      const handler = this.dependencies.handlerProvider.get(quote.method);
      await handler.validateQuoteForPrepare?.(quote as any);
      await this.dependencies.mintService.assertMethodUnitSupported(
        quote.mintUrl,
        4,
        quote.method,
        quote.method === 'onchain' ? quote.unit : { amount, unit: quote.unit },
      );
      const metadata = await this.dependencies.mintService.refreshAndCommitIfStale(quote.mintUrl);
      const activeKeys = selectActiveOutputKeyset(
        quote.mintUrl,
        quote.unit,
        metadata.keysets,
        mintOutputPolicy([quote]),
      );
      const seed = await this.dependencies.loadSeed();
      const operationId = generateSubId();
      const now = Date.now();
      result = await this.runChecked(quote, (tx) =>
        tx.perform(prepareMint, {
          operationId,
          mintUrl: quote.mintUrl,
          method: quote.method,
          quoteId: quote.quoteId,
          amount,
          unit: quote.unit,
          activeKeys,
          check,
          seed,
          now,
        }),
      );
    } finally {
      releaseMintLock();
    }
    if (result.changed) {
      if (result.counter) this.dependencies.eventBus.emit('counter:updated', result.counter);
      this.dependencies.eventBus.emit('mint-op:pending', {
        mintUrl: result.operation.mintUrl,
        operationId: result.operation.id,
        operation: result.operation,
      });
    }
    return result.operation;
  }

  async execute(operationId: string): Promise<MintOperation> {
    await this.assertCanResolve(operationId);
    while (true) {
      const operation = await this.dependencies.mintOperationQueries.getById(operationId);
      if (!operation) {
        throw new Error(`Operation ${operationId} not found`);
      }

      if (isTerminalOperation(operation)) {
        return operation;
      }

      if (operation.state === 'executing') {
        if (this.isOperationLocked(operationId)) {
          await this.operationIdLock.waitForUnlock(operationId);
          continue;
        }

        try {
          await this.recoverExecutingOperation(operation);
        } catch (error) {
          if (!(error instanceof OperationInProgressError)) {
            throw error;
          }

          await this.operationIdLock.waitForUnlock(operationId);
        }

        const recovered = await this.dependencies.mintOperationQueries.getById(operationId);
        if (recovered?.state === 'executing') {
          throw new Error(`Operation ${operationId} remains executing after recovery`);
        }
        continue;
      }

      if (operation.state !== 'pending') {
        throw new Error(
          `Cannot execute operation ${operationId}: expected state 'pending' but found '${operation.state}'`,
        );
      }

      const { reservation } = await this.readClaimFacts(operation);
      if (reservation.kind === 'legacy') {
        await this.recoverLegacyQuote(operation, operationId);
        return (await this.getOperation(operationId)) ?? operation;
      }
      if (reservation.kind === 'reserved' && reservation.id !== operationId) return operation;
      return this.executeReadyOperation(operationId);
    }
  }

  private async executeReadyOperation(operationId: string): Promise<MintOperation> {
    const releaseLock = await this.acquireOperationLockAfterWait(operationId);
    try {
      const operation = await this.dependencies.mintOperationQueries.getById(operationId);
      if (operation && isTerminalOperation(operation)) {
        return operation;
      }
      if (!operation || operation.state !== 'pending') {
        throw new Error(
          `Cannot execute operation ${operationId}: expected state 'pending' but found '${
            operation?.state ?? 'not found'
          }'`,
        );
      }
      if (!(await this.dependencies.mintService.isTrustedMint(operation.mintUrl))) {
        throw new UnknownMintError(`Mint ${operation.mintUrl} is not trusted`);
      }

      await this.dependencies.mintService.refreshAndCommitIfStale(operation.mintUrl);
      let observedQuote: MintQuote | undefined;
      if (operation.method !== 'bolt11') {
        const quote = await this.runChecked(operationId, async (tx) => {
          await tx.mintMetadata.assertTrusted(operation.mintUrl);
          await tx.mintQuoteClaims.assertReserved(operation, operationId);
          return tx.mintQuotes.getMintQuote(operation.mintUrl, operation.method, operation.quoteId);
        });
        if (!quote) throw new Error(`Mint quote ${operation.quoteId} was not found`);
        observedQuote = await this.dependencies.quoteLifecycle.refreshMintQuoteForClaim(quote);
      }
      const now = Date.now();
      const authorization = await this.runChecked(operationId, (tx) =>
        tx.perform(beginMintExecution, { operationId, now }),
      );
      if (authorization.operation.state === 'failed') {
        if (authorization.changed) {
          this.dependencies.eventBus.emit('mint-op:failed', {
            mintUrl: authorization.operation.mintUrl,
            operationId: authorization.operation.id,
            operation: authorization.operation,
          });
        }
        return authorization.operation;
      }
      if (!authorization.changed || authorization.operation.state !== 'executing')
        return authorization.operation;
      const executing = authorization.operation;

      this.dependencies.eventBus.emit('mint-op:executing', {
        mintUrl: executing.mintUrl,
        operationId: executing.id,
        operation: executing,
      });

      let result: MintExecutionResult;
      if (authorization.restoreOnly) {
        result = { status: 'ALREADY_ISSUED' };
      } else {
        // Only a definitive keyset rejection of the initial mint request proves non-issuance
        // (ADR-0018); errors during post-issuance Restore must keep the operation recoverable.
        const handler = this.dependencies.handlerProvider.get(executing.method);
        const wallet = await this.dependencies.walletService.getWallet(
          executing.mintUrl,
          executing.unit,
        );
        try {
          result = await handler.execute({
            mintAdapter: this.dependencies.mintAdapter,
            logger: this.dependencies.logger,
            operation: executing as any,
            observedQuote,
            wallet,
          });
        } catch (e) {
          if (e instanceof MintOperationError && isDefinitiveKeysetRejection(String(e.code))) {
            return await this.failOperation(executing, e.message, {
              code: String(e.code),
              retryable: true,
            });
          }
          return await this.recoverAfterExecutionError(executing, e);
        }
      }

      try {
        switch (result.status) {
          case 'ISSUED':
            return await this.finalizeIssuedOperation(executing, result.proofs);
          case 'ALREADY_ISSUED':
            return await this.finalizeIssuedOperation(
              executing,
              (await this.savedOutputs(executing)) === 'complete'
                ? []
                : await this.restoreOutputs(executing),
            );
          case 'FAILED':
            throw new Error(result.error ?? 'Mint execution failed');
          default: {
            const exhaustive: never = result;
            throw new Error(`Unexpected mint execution result: ${String(exhaustive)}`);
          }
        }
      } catch (e) {
        return await this.recoverAfterExecutionError(executing, e);
      }
    } finally {
      releaseLock();
    }
  }

  async finalize(operationId: string): Promise<MintOperation> {
    await this.assertCanResolve(operationId);
    const operation = await this.dependencies.mintOperationQueries.getById(operationId);
    if (!operation) {
      throw new Error(`Operation ${operationId} not found`);
    }

    if (isTerminalOperation(operation)) {
      this.dependencies.logger?.debug('Operation already finalized', { operationId });
      return operation;
    }

    if (operation.state === 'pending') {
      return this.execute(operation.id);
    }

    if (operation.state === 'executing') {
      await this.recoverExecutingOperation(operation as ExecutingMintOperation);
      const updated = await this.dependencies.mintOperationQueries.getById(operationId);
      if (updated && isTerminalOperation(updated)) {
        return updated;
      }
      if (updated?.state === 'pending') {
        throw new Error(`Operation ${operationId} remains pending after recovery`);
      }
      throw new Error(
        `Unable to finalize operation ${operationId} in state '${updated?.state ?? 'missing'}'`,
      );
    }

    throw new Error(
      `Cannot finalize operation ${operationId} in state '${operation.state}'. Expected 'pending' or 'executing'.`,
    );
  }

  async recoverPendingOperations(): Promise<void> {
    if (this.recoveryLock) {
      throw new Error('Recovery is already in progress');
    }

    let releaseRecoveryLock: () => void;
    this.recoveryLock = new Promise<void>((resolve) => {
      releaseRecoveryLock = resolve;
    });

    try {
      const initOps = await this.dependencies.mintOperationQueries.getByState('init');
      const pending = await this.dependencies.mintOperationQueries.getPending();
      // A reserved executing owner may still have unreserved legacy plans waiting behind it.
      pending.sort((a, b) => Number(b.state === 'executing') - Number(a.state === 'executing'));
      const visited = new Set<string>();
      for (const op of [...initOps, ...pending]) {
        if (visited.has(op.id) || !(await this.canResolve(op.id))) continue;
        try {
          if (op.state === 'init') {
            await this.recoverInitOperation(op);
            continue;
          }
          if (isTerminalOperation(op)) continue;
          const { reservation } = await this.readClaimFacts(op);
          if (reservation.kind === 'legacy') {
            for (const original of reservation.standalone) visited.add(original.id);
            await this.recoverLegacyQuote(op);
          } else if (reservation.kind === 'reserved' && reservation.id === op.id) {
            if (op.state === 'executing') await this.recoverExecutingOperation(op);
            else if (await this.dependencies.mintService.isTrustedMint(op.mintUrl))
              await this.checkPendingOperation(op.id);
          }
        } catch (error) {
          if (error instanceof OperationInProgressError) continue;
          this.dependencies.logger?.warn('Could not recover mint operation', {
            operationId: op.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.recoveryLock = null;
      releaseRecoveryLock!();
    }
  }

  /**
   * Old pending requests may have been signed before a crash. Inspect every original output set
   * before replaying anything. An underfunded earlier plan must not hide a later signed one.
   */
  private async recoverLegacyQuote(ref: MintQuoteRef, targetId?: string): Promise<void> {
    const { reservation } = await this.runChecked(ref, (tx) => tx.mintQuoteClaims.getFacts(ref));
    if (reservation.kind !== 'legacy' || !reservation.standalone.length) return;
    await this.dependencies.quoteLifecycle.ensureMintQuoteRecordForOperation(
      reservation.standalone[0]!,
    );
    let unresolved = false;
    for (const operation of reservation.standalone) {
      if (!(await this.canResolve(operation.id))) return;
      try {
        const saved = await this.savedOutputs(operation);
        if (
          saved !== 'complete' &&
          !(await this.dependencies.mintService.isTrustedMint(ref.mintUrl))
        ) {
          unresolved = true;
          continue;
        }
        const proofs = saved === 'complete' ? [] : await this.restoreOutputs(operation);
        if (saved !== 'complete' && !proofs.length) {
          if (saved === 'partial') unresolved = true;
          continue;
        }
        if (targetId && targetId !== operation.id) {
          unresolved = true;
          continue;
        }
        // Adopt and settle in one transaction. No new submission is authorized by this branch.
        const now = Date.now();
        const result = await this.runChecked(operation.id, async (tx) => {
          const executing = await tx.perform(adoptLegacyMint, { operation, signed: true, now });
          if (!executing) return;
          return tx.perform(applyMintResult, { operation: executing, proofs, now });
        });
        if (result?.changed) this.publishFinalized(result);
        else unresolved = true;
      } catch (error) {
        unresolved = true;
        this.dependencies.logger?.warn('Could not establish the outcome of an old mint request', {
          operationId: operation.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (unresolved) return;
    // Each successful replay removes one old request. Re-read after every settlement so a crash
    // or a competing recovery can never turn an outstanding plan into available balance.
    for (let remaining = reservation.standalone.length; remaining > 0; remaining--) {
      const current = (await this.readClaimFacts(ref)).reservation;
      if (current.kind !== 'legacy') return;
      const operation = current.firstExecutingId
        ? current.standalone.find((op) => op.id === current.firstExecutingId)
        : current.standalone[0];
      if (!operation || (targetId && operation.id !== targetId)) return;
      const release = await this.acquireOperationLock(operation.id);
      try {
        if (operation.state === 'pending') {
          if (!(await this.dependencies.mintService.isTrustedMint(ref.mintUrl))) return;
          const quote = await this.dependencies.quoteLifecycle.getMintQuote(
            ref.mintUrl,
            ref.method,
            ref.quoteId,
          );
          if (!quote) return;
          await this.dependencies.quoteLifecycle.refreshMintQuoteForClaim(quote);
        }
        const now = Date.now();
        const executing = await this.runChecked(operation.id, (tx) =>
          tx.perform(adoptLegacyMint, { operation, signed: false, now }),
        );
        if (!executing) return;
        if (operation.state === 'pending')
          this.dependencies.eventBus.emit('mint-op:executing', {
            mintUrl: executing.mintUrl,
            operationId: executing.id,
            operation: executing,
          });
        await this.recoverExecutingOperation(executing, { skipLock: true });
      } finally {
        release();
      }
    }
  }

  async recoverExecutingOperation(
    op: ExecutingMintOperation,
    options?: { skipLock?: boolean },
  ): Promise<void> {
    await this.assertCanResolve(op.id);
    const { reservation } = await this.readClaimFacts(op);
    if (reservation.kind === 'legacy') return this.recoverLegacyQuote(op, op.id);
    if (reservation.kind !== 'reserved' || reservation.id !== op.id) return;
    const releaseLock = options?.skipLock ? undefined : await this.acquireOperationLock(op.id);
    try {
      const current = await this.dependencies.mintOperationQueries.getById(op.id);
      if (!current) {
        this.dependencies.logger?.warn('Mint operation missing during recovery', {
          operationId: op.id,
        });
        return;
      }

      if (isTerminalOperation(current)) {
        return;
      }

      if (current.state !== 'executing') {
        this.dependencies.logger?.debug('Mint operation not executing during recovery', {
          operationId: current.id,
          state: current.state,
        });
        return;
      }

      const executing = current as ExecutingMintOperation;

      const saved = await this.savedOutputs(executing);
      if (saved === 'complete') {
        await this.finalizeIssuedOperation(executing);
        return;
      }

      if (!(await this.dependencies.mintService.isTrustedMint(executing.mintUrl))) {
        this.dependencies.logger?.warn(
          'Mint is not trusted, skipping recovery of executing mint operation',
          {
            operationId: executing.id,
            mintUrl: executing.mintUrl,
            quoteId: executing.quoteId,
          },
        );
        return;
      }

      assertUniformMintOutputKeysets(executing.outputData, mintOutputPolicy([executing]));
      if (saved === 'partial') {
        // Partial local proof evidence rules out a safe replay, even after an empty Restore.
        const proofs = await this.restoreOutputs(executing);
        if (proofs.length) await this.finalizeIssuedOperation(executing, proofs);
        return;
      }
      const handler = this.dependencies.handlerProvider.get(executing.method);
      const wallet = await this.dependencies.walletService.getWallet(
        executing.mintUrl,
        executing.unit,
      );
      const facts = await this.runChecked(executing.id, async (tx) => {
        await tx.mintMetadata.assertTrusted(executing.mintUrl);
        await tx.mintQuoteClaims.assertReserved(executing, executing.id);
        return tx.mintQuoteClaims.getFacts(executing);
      });
      // A retry after an interrupted Restore must not resubmit against a stale remote response.
      const quote =
        executing.method === 'bolt11'
          ? await this.dependencies.quoteLifecycle.getMintQuote(
              executing.mintUrl,
              'bolt11',
              executing.quoteId,
            )
          : undefined;
      const result = await handler.recoverExecuting({
        observedQuote:
          quote?.method === 'bolt11' && quote.amountIssued.equals(quote.amount) ? quote : undefined,
        mintAdapter: this.dependencies.mintAdapter,
        logger: this.dependencies.logger,
        operation: executing as any,
        wallet,
        localClaimabilityFacts: { finalizedAmount: facts.finalizedAmount },
        restoreOutputs: () => this.restoreOutputs(executing),
        recordQuoteSnapshot: async (snapshot) => {
          await this.dependencies.quoteLifecycle.recordMintQuoteSnapshot(
            executing.mintUrl,
            executing.method,
            snapshot,
          );
        },
      });

      switch (result.status) {
        case 'ISSUED': {
          await this.finalizeIssuedOperation(executing, result.proofs);
          break;
        }
        case 'UNRESOLVED':
        case 'REJECTED':
          // A rejection on replay cannot establish what happened to the original request.
          await this.deferRecovery(executing, result.error);
          break;
      }
    } finally {
      if (releaseLock) {
        releaseLock();
      }
    }
  }

  async getOperation(operationId: string): Promise<MintOperation | null> {
    return this.dependencies.mintOperationQueries.getById(operationId);
  }

  async listOperationsByQuote(mintUrl: string, quoteId: string): Promise<MintOperation[]> {
    const operations = await this.dependencies.mintOperationQueries.getByMintUrl(
      normalizeMintUrl(mintUrl),
    );
    return operations
      .filter((operation) => operation.quoteId === quoteId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  /** Classify once from one local snapshot. Admission and authorization recheck in their own scope. */
  async getMintQuoteClaim(
    identity: MintQuoteRef,
    retry = false,
  ): Promise<MintQuoteClaim | undefined> {
    const ref = { ...identity, mintUrl: normalizeMintUrl(identity.mintUrl) };
    const local = await this.runChecked(ref, async (tx) => {
      await tx.mintMetadata.assertTrusted(ref.mintUrl);
      const quote = await tx.mintQuotes.getMintQuote(ref.mintUrl, ref.method, ref.quoteId);
      if (!quote) return;
      const facts = await tx.mintQuoteClaims.getFacts(quote);
      const keysetId =
        retry && facts.reservation.kind === 'free'
          ? await tx.mintMetadata.activeOutputKeysetId(
              quote.mintUrl,
              quote.unit,
              mintOutputPolicy([quote]),
            )
          : undefined;
      return { quote, facts, keysetId };
    });
    if (!local) return;
    const { facts } = local;
    const { reservation, finalizedAmount } = facts;
    if (reservation.kind === 'legacy')
      return reservation.standalone.length ? { kind: 'legacy', ref } : undefined;
    const owner = reservation.kind === 'reserved' ? reservation.standalone : undefined;
    if (reservation.kind === 'reserved' && owner?.state !== 'pending') return;
    if (!owner && facts.fixedClaimId) return;
    const check = await checkMintQuoteRemainder(
      this.dependencies.quoteLifecycle,
      local.quote,
      facts,
    );
    const quote = check?.quote ?? local.quote;
    const assessment = assessMintQuoteClaimability(quote, {
      finalizedAmount,
      requestedAmount: owner?.amount,
    });
    const evidence = [quote.amountPaid, quote.amountIssued, finalizedAmount, local.keysetId].join(
      '/',
    );
    if (owner) {
      if (assessment.status === 'claimable' || assessment.status === 'complete')
        return { kind: 'pending', id: owner.id };
      return;
    }
    if (assessment.status !== 'claimable' || !assessment.claimAmount) return;
    return {
      kind: 'available',
      mintUrl: quote.mintUrl,
      method: quote.method,
      quoteId: quote.quoteId,
      unit: quote.unit,
      amount: assessment.claimAmount,
      check: check ?? { quote, finalizedAmount },
      evidence,
    };
  }

  async claimMintQuote(claim: MintQuoteClaim): Promise<void> {
    if (claim.kind === 'legacy') return this.recoverLegacyQuote(claim.ref);
    const id =
      claim.kind === 'pending'
        ? claim.id
        : (await this.prepare(claim, claim.amount, claim.check)).id;
    await this.execute(id);
  }

  private readClaimFacts(quote: MintQuoteRef): Promise<MintQuoteClaimFacts> {
    return this.dependencies.transactionRunner.run((tx) => tx.mintQuoteClaims.getFacts(quote));
  }

  async getInFlightOperations(): Promise<MintOperation[]> {
    return this.dependencies.mintOperationQueries.getPending();
  }

  private async recoverInitOperation(op: InitMintOperation): Promise<void> {
    const releaseLock = await this.acquireOperationLock(op.id);
    try {
      await this.runChecked(op.id, (tx) => tx.perform(cleanupMintInit, op.id));
    } finally {
      releaseLock();
    }
  }

  async getPendingOperations(): Promise<PendingMintOperation[]> {
    const ops = await this.dependencies.mintOperationQueries.getByState('pending');
    return ops.filter((op): op is PendingMintOperation => op.state === 'pending');
  }

  private async recoverAfterExecutionError(
    op: ExecutingMintOperation,
    error: unknown,
  ): Promise<MintOperation> {
    try {
      await this.recoverExecutingOperation(op, { skipLock: true });
      this.dependencies.logger?.info('Recovered executing mint operation after failure', {
        operationId: op.id,
      });
    } catch (recoveryError) {
      this.dependencies.logger?.warn(
        'Failed to recover executing mint operation, will retry on startup',
        {
          operationId: op.id,
          error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
        },
      );
    }
    const current = await this.dependencies.mintOperationQueries.getById(op.id);
    if (current && isTerminalOperation(current)) return current;
    throw error;
  }

  private async restoreOutputs(
    op: PendingMintOperation | ExecutingMintOperation,
  ): Promise<Proof[]> {
    const metadata = await this.dependencies.mintService.refreshAndCommitIfStale(op.mintUrl);
    const wallet = await this.dependencies.walletService.getWallet(op.mintUrl, op.unit);
    return restoreOutputProofs(wallet, metadata.keysets, op.unit, op.outputData, {
      requireComplete: true,
    });
  }

  private async finalizeIssuedOperation(
    op: ExecutingMintOperation,
    proofs: Proof[] = [],
  ): Promise<FinalizedMintOperation> {
    const now = Date.now();
    const result = await this.runChecked(op.id, (tx) =>
      tx.perform(applyMintResult, { operation: op, proofs, now }),
    );
    if (result.changed) this.publishFinalized(result);
    return result.operation;
  }

  private publishFinalized(result: ApplyMintResult): void {
    const op = result.operation;
    for (const keysetId of new Set(result.proofs.map((proof) => proof.id))) {
      this.dependencies.eventBus.emit('proofs:saved', {
        mintUrl: op.mintUrl,
        keysetId,
        proofs: result.proofs.filter((proof) => proof.id === keysetId),
      });
    }
    this.dependencies.eventBus.emit('mint-op:finalized', {
      mintUrl: op.mintUrl,
      operationId: op.id,
      operation: result.operation,
    });
  }

  private async failOperation(
    op: ExecutingMintOperation,
    error: string,
    options?: { code?: string; retryable?: boolean },
  ): Promise<MintOperation> {
    const now = Date.now();
    const result = await this.runChecked(op.id, (tx) =>
      tx.perform(failMint, {
        operationId: op.id,
        expectedState: 'executing',
        failure: {
          reason: error,
          ...(options?.code ? { code: options.code } : {}),
          ...(options?.retryable !== undefined ? { retryable: options.retryable } : {}),
          observedAt: now,
        },
        now,
      }),
    );
    if (result.changed && result.operation.state === 'failed')
      this.dependencies.eventBus.emit('mint-op:failed', {
        mintUrl: op.mintUrl,
        operationId: op.id,
        operation: result.operation,
      });
    return result.operation;
  }

  private async deferRecovery(op: ExecutingMintOperation, error?: string): Promise<void> {
    const now = Date.now();
    await this.runChecked(op.id, (tx) =>
      tx.perform(deferMintRecovery, { operation: op, error, now }),
    );
  }

  async observePendingOperation(operationId: string): Promise<PendingMintCheckResult> {
    await this.assertCanResolve(operationId);
    const op = await this.getOperation(operationId);
    if (!op || op.state !== 'pending') {
      throw new Error(
        `Cannot check operation ${operationId}: expected state 'pending' but found '${
          op?.state ?? 'not found'
        }'`,
      );
    }
    const { reservation } = await this.readClaimFacts(op);
    if (
      reservation.kind === 'legacy' ||
      (reservation.kind === 'reserved' && reservation.id !== op.id)
    ) {
      if (reservation.kind === 'legacy') await this.recoverLegacyQuote(op, operationId);
      const current = await this.getOperation(operationId);
      return {
        observedRemoteStateAt: Date.now(),
        category: current?.state === 'finalized' ? 'completed' : 'waiting',
      };
    }
    const handler = this.dependencies.handlerProvider.get(op.method);

    const observation = await handler.checkPending({
      operation: op as PendingMintOperation,
      mintAdapter: this.dependencies.mintAdapter,
      logger: this.dependencies.logger,
    });

    let canonicalQuote: MintQuote | undefined;
    if (observation.quoteSnapshot) {
      canonicalQuote = await this.dependencies.quoteLifecycle.recordMintQuoteSnapshot(
        op.mintUrl,
        op.method,
        observation.quoteSnapshot,
      );
    }

    let result: PendingMintCheckResult;
    if (observation.validationFailure) {
      result = {
        observedRemoteStateAt: observation.observedAt,
        quoteSnapshot: observation.quoteSnapshot,
        category: 'terminal',
        terminalFailure: observation.validationFailure,
      };
    } else {
      if (!canonicalQuote) {
        throw new Error(`Pending mint observation for operation ${op.id} has no quote snapshot`);
      }
      const { finalizedAmount } = await this.readClaimFacts(op);
      const assessment = assessMintQuoteClaimability(canonicalQuote, {
        finalizedAmount,
        requestedAmount: op.amount,
      });
      result = {
        observedRemoteStateAt: observation.observedAt,
        quoteSnapshot: observation.quoteSnapshot,
        category:
          assessment.status === 'claimable'
            ? 'ready'
            : assessment.status === 'complete'
              ? 'completed'
              : assessment.status === 'invalid'
                ? 'terminal'
                : 'waiting',
        terminalFailure:
          assessment.status === 'invalid'
            ? {
                reason: `Mint quote ${op.quoteId} has invalid claimability accounting`,
                code: 'invalid_quote',
                retryable: false,
                observedAt: observation.observedAt,
              }
            : undefined,
      };
    }

    if (result.category === 'terminal' && result.terminalFailure) {
      await this.failPendingOperation(op, result.terminalFailure);
    }

    return result;
  }

  async checkPendingOperation(operationId: string): Promise<PendingMintCheckResult> {
    const result = await this.observePendingOperation(operationId);

    if (result.category === 'ready' || result.category === 'completed') {
      await this.finalize(operationId);
    }

    return result;
  }

  private async failPendingOperation(
    op: PendingMintOperation,
    terminalFailure: FailedMintOperation['terminalFailure'],
  ): Promise<FailedMintOperation | FinalizedMintOperation> {
    if (!terminalFailure) {
      throw new Error(`Cannot fail pending operation ${op.id} without terminal failure details`);
    }

    const now = Date.now();
    const result = await this.runChecked(op.id, (tx) =>
      tx.perform(failMint, {
        operationId: op.id,
        expectedState: 'pending',
        failure: terminalFailure,
        now,
      }),
    );
    if (result.changed && result.operation.state === 'failed')
      this.dependencies.eventBus.emit('mint-op:failed', {
        mintUrl: op.mintUrl,
        operationId: op.id,
        operation: result.operation,
      });
    return result.operation;
  }

  private async savedOutputs(
    op: PendingOrLaterOperation,
  ): Promise<'empty' | 'partial' | 'complete'> {
    const secrets = getOutputProofSecrets(op);
    const saved = await this.dependencies.proofQueries.getProofsBySecrets(op.mintUrl, secrets);
    return saved.length === 0 ? 'empty' : saved.length === secrets.length ? 'complete' : 'partial';
  }
}
