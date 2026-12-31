import { Amount, type AmountLike } from '@cashu/cashu-ts';
import { publishOrDefer, type DeferPublication } from '../events/DeferredPublication.ts';
import type { UnitAmount } from '../amounts.ts';
import { DEFAULT_UNIT, normalizeUnit, normalizeUnitAmount } from '../amounts.ts';
import type { EventBus } from '../events/EventBus';
import type { CoreEvents } from '../events/types';
import type { MintAdapter } from '../infra';
import type { MeltHandlerProvider } from '../infra/handlers/melt';
import type { MintHandlerProvider } from '../infra/handlers/mint';
import type { Logger } from '../logging/Logger';
import {
  applyBolt11MintQuoteStateFallback,
  getMintQuoteAmount,
  mintQuoteFromBolt11Response,
  mintQuoteFromBolt12Response,
  mintQuoteFromOnchainResponse,
  mintQuoteToMethodSnapshot,
  isStatefulMintQuote,
  type MintQuote,
} from '../models/MintQuote';
import {
  mintQuoteObservationFromBolt11Response,
  mintQuoteObservationFromBolt12Response,
  mintQuoteObservationFromOnchainResponse,
} from '../models/MintQuoteObservationFactory.ts';
import { meltQuoteToMethodSnapshot, type MeltQuote } from '../models/MeltQuote';
import {
  MintQuoteValidationError,
  ProofValidationError,
  QuoteIdentityConflictError,
  UnknownMintError,
} from '../models/Error';
import type { MeltQuoteRepository, MintQuoteRepository, ProofRepository } from '../repositories';
import type { MintService } from '../services/MintService';
import type { WalletService } from '../services/WalletService';
import type { InitMeltOperation } from '../operations/melt/MeltOperation';
import { normalizeMintUrl } from '../utils';
import type {
  MeltMethod,
  MeltMethodInputData,
  MeltMethodQuoteSnapshot,
} from '../operations/melt/MeltMethodHandler';
import { normalizeMeltMethodData } from '../operations/melt/MeltMethodHandler';
import { MintScopedLock } from '../operations/MintScopedLock';
import type { InitMintOperation, PendingOrLaterOperation } from '../operations/mint/MintOperation';
import type {
  MintMethod,
  MintMethodCreateQuoteData,
  MintMethodQuoteImportSnapshot,
  MintMethodQuoteSnapshot,
  MintMethodRemoteState,
} from '../operations/mint/MintMethodHandler';
import type { MeltQuoteRef, MintQuoteRef, QuoteIdentity } from '../models/QuoteIdentity';
import { normalizeBolt11MintQuoteAccounting } from './Bolt11MintQuoteAccounting.ts';
import {
  confirmsMintQuoteAccounting,
  matchesMintQuoteIdentity,
  resolveMintQuoteObservation,
} from './MintQuoteObservation.ts';
import { MintQuoteFreshness } from './MintQuoteFreshness.ts';
import { assessMintQuoteClaimability } from '../models/MintQuoteClaimability.ts';

function serializeMeltChange(change: MeltQuote['change']): NonNullable<MeltQuote['change']> {
  return change ?? [];
}

function getMeaningfulMeltQuoteFields(quote: MeltQuote): unknown {
  const base = {
    method: quote.method,
    quoteId: quote.quoteId,
    request: quote.request,
    amount: quote.amount.toString(),
    unit: quote.unit,
    expiry: quote.expiry,
    state: quote.state,
    change: serializeMeltChange(quote.change),
  };

  if (quote.method === 'onchain') {
    return {
      ...base,
      fee_options: quote.fee_options.map((option) => ({
        fee_index: option.fee_index,
        fee_reserve: option.fee_reserve.toString(),
        estimated_blocks: option.estimated_blocks,
      })),
      outpoint: quote.outpoint ?? null,
    };
  }

  return {
    ...base,
    fee_reserve: quote.fee_reserve.toString(),
    payment_preimage: quote.payment_preimage ?? null,
  };
}

function getMeltQuoteChange(existing: MeltQuote | null, incoming: MeltQuote): boolean {
  if (!existing) {
    return true;
  }

  return (
    JSON.stringify(getMeaningfulMeltQuoteFields(existing)) !==
    JSON.stringify(getMeaningfulMeltQuoteFields(incoming))
  );
}

function mergePaidMeltQuoteSettlement(existing: MeltQuote, incoming: MeltQuote): MeltQuote | null {
  if (
    existing.state !== 'PAID' ||
    incoming.state !== 'PAID' ||
    existing.method !== incoming.method
  ) {
    return null;
  }

  let changed = false;
  let merged = {
    ...existing,
    lastObservedRemoteState: incoming.lastObservedRemoteState ?? existing.lastObservedRemoteState,
    lastObservedRemoteStateAt:
      incoming.lastObservedRemoteStateAt ?? existing.lastObservedRemoteStateAt,
    updatedAt: incoming.updatedAt,
  } as MeltQuote;

  if (!Array.isArray(existing.change) && Array.isArray(incoming.change)) {
    merged = { ...merged, change: incoming.change } as MeltQuote;
    changed = true;
  }

  if (existing.method === 'onchain' && incoming.method === 'onchain') {
    if (existing.outpoint == null && incoming.outpoint != null) {
      merged = { ...merged, outpoint: incoming.outpoint } as MeltQuote;
      changed = true;
    }
  } else if (existing.method !== 'onchain' && incoming.method !== 'onchain') {
    if (existing.payment_preimage == null && incoming.payment_preimage != null) {
      merged = { ...merged, payment_preimage: incoming.payment_preimage } as MeltQuote;
      changed = true;
    }
  }

  return changed ? merged : null;
}

export interface QuoteLifecycleDeps {
  mintHandlerProvider: MintHandlerProvider;
  meltHandlerProvider: MeltHandlerProvider;
  mintQuoteRepository: MintQuoteRepository;
  meltQuoteRepository: MeltQuoteRepository;
  proofRepository: ProofRepository;
  mintService: MintService;
  walletService: WalletService;
  mintAdapter: MintAdapter;
  eventBus: EventBus<CoreEvents>;
  logger?: Logger;
  withMintQuoteTransaction?: <T>(fn: (repository: MintQuoteRepository) => Promise<T>) => Promise<T>;
}

export class QuoteLifecycle {
  readonly mintQuoteFreshness = new MintQuoteFreshness();
  private readonly mintHandlerProvider: MintHandlerProvider;
  private readonly meltHandlerProvider: MeltHandlerProvider;
  private readonly mintQuoteRepository: MintQuoteRepository;
  private readonly meltQuoteRepository: MeltQuoteRepository;
  private readonly proofRepository: ProofRepository;
  private readonly mintService: MintService;
  private readonly walletService: WalletService;
  private readonly mintAdapter: MintAdapter;
  private readonly eventBus: EventBus<CoreEvents>;
  private readonly logger?: Logger;
  private readonly withMintQuoteTransaction: NonNullable<
    QuoteLifecycleDeps['withMintQuoteTransaction']
  >;
  private readonly mintQuoteObservationLock = new MintScopedLock();
  private readonly meltQuoteObservationLock = new MintScopedLock();

  constructor(deps: QuoteLifecycleDeps) {
    this.mintHandlerProvider = deps.mintHandlerProvider;
    this.meltHandlerProvider = deps.meltHandlerProvider;
    this.mintQuoteRepository = deps.mintQuoteRepository;
    this.meltQuoteRepository = deps.meltQuoteRepository;
    this.proofRepository = deps.proofRepository;
    this.mintService = deps.mintService;
    this.walletService = deps.walletService;
    this.mintAdapter = deps.mintAdapter;
    this.eventBus = deps.eventBus;
    this.logger = deps.logger;
    this.withMintQuoteTransaction =
      deps.withMintQuoteTransaction ?? ((fn) => fn(this.mintQuoteRepository));
  }

  private buildDeps() {
    return {
      proofRepository: this.proofRepository,
      walletService: this.walletService,
      mintService: this.mintService,
      mintAdapter: this.mintAdapter,
      eventBus: this.eventBus,
      logger: this.logger,
    };
  }

  private async refreshResolvedMintQuote(
    existing: MintQuote,
    defer?: DeferPublication,
    purpose: 'observe' | 'claim' = 'observe',
  ): Promise<MintQuote> {
    const order = this.mintQuoteFreshness.begin();
    const remote = await this.mintHandlerProvider.get(existing.method).fetchRemoteQuote({
      ...this.buildDeps(),
      quote: existing,
    });
    if (!existing.reusable) {
      const { quote, remoteStateChanged } =
        await this.resolveAndPersistMintQuoteObservation(remote);
      this.emitMintQuoteUpdatedIfNeeded(quote, remoteStateChanged, defer);
      return quote;
    }
    if (
      normalizeMintUrl(remote.mintUrl) !== normalizeMintUrl(existing.mintUrl) ||
      remote.method !== existing.method ||
      !matchesMintQuoteIdentity(existing, mintQuoteToMethodSnapshot(remote))
    )
      throw new MintQuoteValidationError(
        `Mint quote ${existing.quoteId} changed identity during issuance`,
      );
    return this.acceptReusableMintQuote(remote, order, purpose, defer);
  }

  /** Attribute a direct reply to the canonical row before publishing or reusing its accounting. */
  private async acceptReusableMintQuote(
    remote: MintQuote,
    order: number,
    purpose: 'create' | 'observe' | 'claim',
    defer?: DeferPublication,
  ): Promise<MintQuote> {
    const observation = this.mintQuoteFreshness.received(order);
    const snapshot = mintQuoteToMethodSnapshot(remote);
    const { quote, remoteStateChanged, disposition } =
      await this.resolveAndPersistMintQuoteObservationUnderLock(remote, (current) => {
        if (current ? !matchesMintQuoteIdentity(current, snapshot) : purpose !== 'create')
          throw new MintQuoteValidationError(
            `Mint quote ${remote.quoteId} changed identity during ${purpose}`,
          );
        return remote;
      });
    if (confirmsMintQuoteAccounting(remote, quote, disposition)) {
      this.mintQuoteFreshness.record(quote, observation);
    } else if (purpose !== 'observe') {
      throw new MintQuoteValidationError(
        `Mint quote ${remote.quoteId} has stale or conflicting accounting`,
      );
    }
    this.emitMintQuoteUpdatedIfNeeded(quote, remoteStateChanged, defer);
    return quote;
  }

  getMintQuoteForAdmission(quote: MintQuote): Promise<MintQuote> {
    return this.mintQuoteFreshness.forAdmission(quote, () => this.refreshMintQuoteForClaim(quote));
  }

  /** Execution always checks the mint, even immediately after preparation. */
  refreshMintQuoteForClaim(existing: MintQuote): Promise<MintQuote> {
    return this.refreshResolvedMintQuote(existing, undefined, 'claim');
  }

  private async refreshResolvedMeltQuote(
    existingQuote: MeltQuote,
    defer?: DeferPublication,
  ): Promise<MeltQuote> {
    const handler = this.meltHandlerProvider.get(existingQuote.method);
    const refreshed = await handler.fetchRemoteQuote({
      ...this.buildDeps(),
      quote: existingQuote,
    });

    const quote = await this.recordMeltQuoteObservation(refreshed, defer);
    return quote;
  }

  async createMintQuote(
    mintUrl: string,
    intent: UnitAmount,
    method?: 'bolt11',
    defer?: DeferPublication,
  ): Promise<MintQuote>;
  async createMintQuote<M extends MintMethod>(
    mintUrl: string,
    method: M,
    createQuoteData: MintMethodCreateQuoteData<M>,
    defer?: DeferPublication,
  ): Promise<MintQuote<M>>;
  async createMintQuote(
    mintUrl: string,
    methodOrIntent: MintMethod | UnitAmount,
    createQuoteDataOrMethod?: MintMethodCreateQuoteData | 'bolt11',
    defer?: DeferPublication,
  ): Promise<MintQuote> {
    const method =
      typeof methodOrIntent === 'string'
        ? methodOrIntent
        : typeof createQuoteDataOrMethod === 'string'
          ? createQuoteDataOrMethod
          : 'bolt11';
    const createQuoteData =
      typeof methodOrIntent === 'string'
        ? (createQuoteDataOrMethod as MintMethodCreateQuoteData)
        : ({ amount: normalizeUnitAmount(methodOrIntent) } as MintMethodCreateQuoteData);
    const parsed =
      'amount' in createQuoteData && createQuoteData.amount !== undefined
        ? normalizeUnitAmount(createQuoteData.amount)
        : undefined;
    const unit =
      parsed?.unit ??
      normalizeUnit('unit' in createQuoteData ? createQuoteData.unit : undefined, {
        defaultUnit: DEFAULT_UNIT,
      });
    const trusted = await this.mintService.isTrustedMint(mintUrl);
    if (!trusted) {
      throw new UnknownMintError(`Mint ${mintUrl} is not trusted`);
    }

    if (parsed?.amount.isZero()) {
      throw new ProofValidationError('Amount must be a positive number');
    }

    await this.mintService.assertMethodUnitSupported(mintUrl, 4, method, parsed ?? unit, defer);
    const { wallet } = await this.walletService.getWalletWithActiveKeysetId(mintUrl, unit, defer);

    const handler = this.mintHandlerProvider.get(method);
    const order = this.mintQuoteFreshness.begin();
    const quote = await handler.createQuote({
      ...this.buildDeps(),
      mintUrl,
      createQuoteData,
      deferPublication: defer,
      wallet,
    } as any);

    const persistedQuote = quote.reusable
      ? await this.acceptReusableMintQuote(quote, order, 'create', defer)
      : await this.persistCanonicalMintQuote(this.mintQuoteRepository, quote);
    this.logger?.info('Mint quote created', {
      mintUrl: persistedQuote.mintUrl,
      quoteId: persistedQuote.quoteId,
      method,
      amount: getMintQuoteAmount(persistedQuote)?.toString(),
      unit: persistedQuote.unit,
    });
    if (!quote.reusable) this.emitMintQuoteUpdatedIfNeeded(persistedQuote, true, defer);
    return persistedQuote;
  }

  getMintQuote(mintUrl: string, method: MintMethod, quoteId: string): Promise<MintQuote | null> {
    return this.mintQuoteRepository.getMintQuote(mintUrl, method, quoteId);
  }

  getMintQuoteById(identity: QuoteIdentity): Promise<MintQuote | null> {
    return this.mintQuoteRepository.getMintQuoteById(identity);
  }

  getPendingMintQuotes(method?: MintMethod): Promise<MintQuote[]> {
    return this.mintQuoteRepository.getPendingMintQuotes(method);
  }

  async refreshMintQuote(
    mintUrl: string,
    method: MintMethod,
    quoteId: string,
    defer?: DeferPublication,
  ): Promise<MintQuote> {
    const existingQuote = await this.mintQuoteRepository.getMintQuote(mintUrl, method, quoteId);
    if (!existingQuote) {
      throw new Error(`Mint quote ${quoteId} for ${method} at ${mintUrl} was not found`);
    }

    return this.refreshResolvedMintQuote(existingQuote, defer);
  }

  async refreshMintQuoteById(identity: QuoteIdentity): Promise<MintQuote> {
    const existingQuote = await this.mintQuoteRepository.getMintQuoteById(identity);
    if (!existingQuote) {
      throw new Error(`Mint quote ${identity.quoteId} at ${identity.mintUrl} was not found`);
    }

    return this.refreshResolvedMintQuote(existingQuote);
  }

  async requireMintQuoteForPrepare(
    mintUrl: string,
    method: MintMethod,
    quoteId: string,
    expectedUnit?: string,
  ): Promise<MintQuote> {
    const quote = await this.mintQuoteRepository.getMintQuote(mintUrl, method, quoteId);
    if (!quote) {
      throw new Error(`Mint quote ${quoteId} for ${method} at ${mintUrl} was not found`);
    }

    if (expectedUnit && quote.unit !== expectedUnit.toLowerCase()) {
      throw new Error(
        `Mint quote ${quoteId} unit ${quote.unit} does not match requested unit ${expectedUnit}`,
      );
    }

    this.assertMintQuoteCanPrepare(quote, `mint quote ${quoteId}`);
    return quote;
  }

  async requireMintQuoteRefForPrepare(ref: MintQuoteRef): Promise<MintQuote> {
    const quote = await this.mintQuoteRepository.getMintQuoteById({
      mintUrl: ref.mintUrl,
      quoteId: ref.quoteId,
    });
    if (!quote) {
      throw new Error(`Mint quote ${ref.quoteId} at ${ref.mintUrl} was not found`);
    }

    if (quote.method !== ref.method) {
      throw new QuoteIdentityConflictError(
        'mint',
        quote.mintUrl,
        quote.quoteId,
        [ref.method, quote.method],
        `Mint quote ${quote.quoteId} at ${quote.mintUrl} resolved to method ${quote.method}, not requested method ${ref.method}`,
      );
    }

    this.assertMintQuoteCanPrepare(quote, `mint quote ${ref.quoteId}`);
    return quote;
  }

  async loadMintQuoteSnapshotForOperation(op: InitMintOperation): Promise<MintMethodQuoteSnapshot> {
    if (!op.quoteId) {
      throw new Error(`Cannot prepare operation ${op.id}: no mint quote ID is attached`);
    }

    const quote = await this.mintQuoteRepository.getMintQuote(op.mintUrl, op.method, op.quoteId);
    if (!quote) {
      throw new Error(
        `Cannot prepare operation ${op.id}: mint quote ${op.quoteId} for ${op.method} at ${op.mintUrl} was not found`,
      );
    }

    this.assertMintQuoteCanPrepare(quote, `operation ${op.id} mint quote ${op.quoteId}`);

    const quoteAmount = getMintQuoteAmount(quote);
    if (quoteAmount && !quoteAmount.equals(op.amount)) {
      throw new Error(
        `Cannot prepare operation ${op.id}: mint quote ${op.quoteId} amount ${quoteAmount} does not match requested amount ${op.amount}`,
      );
    }

    if (quote.unit !== op.unit) {
      throw new Error(
        `Cannot prepare operation ${op.id}: mint quote ${op.quoteId} unit ${quote.unit} does not match requested unit ${op.unit}`,
      );
    }

    return mintQuoteToMethodSnapshot(quote);
  }

  async importMintQuote<M extends MintMethod>(
    mintUrl: string,
    method: M,
    quote: MintMethodQuoteImportSnapshot<M>,
  ): Promise<MintQuote<M>> {
    const candidate = await this.validateMintQuoteImport(mintUrl, method, quote);
    const { quote: imported, remoteStateChanged } =
      await this.resolveAndPersistMintQuoteObservation(candidate);
    this.emitMintQuoteUpdatedIfNeeded(imported, remoteStateChanged);
    return imported as MintQuote<M>;
  }

  /** A legacy row can fill a missing Quote Identity, but cannot update a canonical quote. */
  async importLegacyMintQuote(legacy: MintQuote<'bolt11'>): Promise<boolean> {
    // Avoid a possible metadata refresh for quotes already imported on a previous startup.
    if (await this.getMintQuoteById(legacy)) return false;
    const candidate = await this.validateMintQuoteImport(
      legacy.mintUrl,
      'bolt11',
      mintQuoteToMethodSnapshot<'bolt11'>(legacy),
    );
    // Resolve against the row read inside the observation transaction, including concurrent imports.
    const { quote, remoteStateChanged, existingQuote } =
      await this.resolveAndPersistMintQuoteObservationUnderLock(
        candidate,
        (existing) => existing ?? candidate,
      );
    this.emitMintQuoteUpdatedIfNeeded(quote, remoteStateChanged);
    return existingQuote === null;
  }

  private async validateMintQuoteImport<M extends MintMethod>(
    mintUrl: string,
    method: M,
    quote: MintMethodQuoteImportSnapshot<M>,
  ): Promise<MintQuote> {
    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    const trusted = await this.mintService.isTrustedMint(normalizedMintUrl);
    if (!trusted) {
      throw new UnknownMintError(`Mint ${normalizedMintUrl} is not trusted`);
    }

    const candidate = this.mintQuoteFromSnapshot(
      normalizedMintUrl,
      method,
      this.normalizeImportedMintQuoteSnapshot(method, quote),
      true,
    );
    await this.assertMintQuoteCapabilities(candidate);
    return candidate;
  }

  private normalizeImportedMintQuoteSnapshot<M extends MintMethod>(
    method: M,
    quote: MintMethodQuoteImportSnapshot<M>,
  ): MintMethodQuoteSnapshot<M> {
    const reportedMethod = (quote as { method?: unknown }).method;
    if (reportedMethod !== undefined && reportedMethod !== method) {
      throw new MintQuoteValidationError(
        `Mint quote ${quote.quote} reports method ${String(reportedMethod)} instead of ${method}`,
      );
    }

    const updatedAt = (quote as { updated_at?: unknown }).updated_at;
    if (
      updatedAt !== undefined &&
      updatedAt !== null &&
      (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt))
    ) {
      throw new MintQuoteValidationError(`Mint quote ${quote.quote} has invalid updated_at`);
    }

    return {
      ...quote,
      ...(method === 'bolt11' ? normalizeBolt11MintQuoteAccounting(quote) : {}),
      method,
      updated_at: updatedAt ?? null,
    } as MintMethodQuoteSnapshot<M>;
  }

  private mintQuoteFromSnapshot(
    mintUrl: string,
    method: MintMethod,
    quote: MintMethodQuoteSnapshot,
    validateAccounting: boolean,
  ): MintQuote {
    if (method === 'bolt11') {
      const bolt11Quote = quote as MintMethodQuoteSnapshot<'bolt11'>;
      const rawAmount = (bolt11Quote as { amount?: unknown }).amount;
      if (rawAmount === undefined || rawAmount === null) {
        throw new MintQuoteValidationError(
          'Mint quote ' + bolt11Quote.quote + ' has invalid amount',
        );
      }

      const amount = Amount.from(rawAmount as AmountLike);
      if (amount.isZero()) {
        throw new MintQuoteValidationError(
          'Mint quote ' + bolt11Quote.quote + ' has invalid amount',
        );
      }

      const response = { ...bolt11Quote, amount };
      return validateAccounting
        ? mintQuoteFromBolt11Response(mintUrl, response)
        : mintQuoteObservationFromBolt11Response(mintUrl, response);
    }

    if (method === 'onchain') {
      const onchainQuote = quote as MintMethodQuoteSnapshot<'onchain'>;
      return validateAccounting
        ? mintQuoteFromOnchainResponse(mintUrl, onchainQuote)
        : mintQuoteObservationFromOnchainResponse(mintUrl, onchainQuote);
    }

    if (method === 'bolt12') {
      const bolt12Quote = quote as MintMethodQuoteSnapshot<'bolt12'>;
      return validateAccounting
        ? mintQuoteFromBolt12Response(mintUrl, bolt12Quote)
        : mintQuoteObservationFromBolt12Response(mintUrl, bolt12Quote);
    }

    throw new Error(`Unsupported mint quote import method ${String(method)}`);
  }

  private async resolveAndPersistMintQuoteObservation(canonicalQuote: MintQuote): Promise<{
    quote: MintQuote;
    remoteStateChanged: boolean;
    existingQuote: MintQuote | null;
  }> {
    return this.resolveAndPersistMintQuoteObservationUnderLock(
      canonicalQuote,
      () => canonicalQuote,
    );
  }

  private async resolveAndPersistMintQuoteObservationUnderLock(
    ref: MintQuoteRef,
    buildObservation: (existing: MintQuote | null) => MintQuote,
  ): Promise<{
    quote: MintQuote;
    remoteStateChanged: boolean;
    existingQuote: MintQuote | null;
    disposition: ReturnType<typeof resolveMintQuoteObservation>['disposition'];
  }> {
    const observationKey = [ref.mintUrl, ref.method, ref.quoteId].join('::');
    const release = await this.mintQuoteObservationLock.acquire(observationKey);
    try {
      return await this.withMintQuoteTransaction(async (repository) => {
        const existing = await repository.getMintQuote(ref.mintUrl, ref.method, ref.quoteId);
        const canonicalQuote = buildObservation(existing);
        const resolution = resolveMintQuoteObservation(existing, canonicalQuote);
        this.warnForIgnoredMintQuoteObservation(resolution.disposition, existing, canonicalQuote);

        if (
          resolution.disposition === 'ignored-stale' ||
          resolution.disposition === 'ignored-conflicting-accounting' ||
          resolution.disposition === 'ignored-invalid-background' ||
          resolution.disposition === 'ignored-unchanged'
        ) {
          return {
            quote: resolution.resolvedQuote,
            remoteStateChanged: false,
            existingQuote: existing,
            disposition: resolution.disposition,
          };
        }

        const persisted = await this.persistCanonicalMintQuote(
          repository,
          resolution.resolvedQuote,
        );
        return {
          quote: persisted,
          remoteStateChanged: resolution.disposition === 'accepted-meaningful-change',
          existingQuote: existing,
          disposition: resolution.disposition,
        };
      });
    } finally {
      release();
    }
  }

  private warnForIgnoredMintQuoteObservation(
    disposition: ReturnType<typeof resolveMintQuoteObservation>['disposition'],
    existing: MintQuote | null,
    incoming: MintQuote,
  ): void {
    const message =
      disposition === 'ignored-invalid-background'
        ? 'Ignoring Mint Quote Observation with invalid accounting'
        : disposition === 'ignored-conflicting-accounting'
          ? 'Ignoring Mint Quote Observation with conflicting accounting at unchanged Remote Quote Update Time'
          : null;
    if (!message) return;

    this.logger?.warn(message, {
      mintUrl: incoming.mintUrl,
      method: incoming.method,
      quoteId: incoming.quoteId,
      existingRemoteUpdatedAt: existing?.remoteUpdatedAt ?? null,
      incomingRemoteUpdatedAt: incoming.remoteUpdatedAt,
      existingAmountPaid: existing?.amountPaid.toString(),
      existingAmountIssued: existing?.amountIssued.toString(),
      incomingAmountPaid: incoming.amountPaid.toString(),
      incomingAmountIssued: incoming.amountIssued.toString(),
    });
  }

  async recordMintQuoteSnapshot(
    mintUrl: string,
    method: MintMethod,
    snapshot: MintMethodQuoteSnapshot,
    defer?: DeferPublication,
  ): Promise<MintQuote> {
    return this.applyMintQuoteSnapshot(mintUrl, method, snapshot, 'operation', defer);
  }

  /** Apply a watched notification only to the quote whose immutable fields it describes. */
  async recordWatchedMintQuoteSnapshot(
    mintUrl: string,
    method: MintMethod,
    snapshot: MintMethodQuoteSnapshot,
  ): Promise<MintQuote> {
    return this.applyMintQuoteSnapshot(mintUrl, method, snapshot, 'watch');
  }

  private async applyMintQuoteSnapshot(
    mintUrl: string,
    method: MintMethod,
    snapshot: MintMethodQuoteSnapshot,
    source: 'operation' | 'watch',
    defer?: DeferPublication,
  ): Promise<MintQuote> {
    const candidate = this.mintQuoteFromSnapshot(mintUrl, method, snapshot, false);
    const observation = this.mintQuoteFreshness.observationFor(
      candidate,
      snapshot,
      source === 'watch',
    );
    const { quote, remoteStateChanged, existingQuote, disposition } =
      await this.resolveAndPersistMintQuoteObservationUnderLock(candidate, (existing) => {
        if (
          (source === 'watch' || candidate.reusable) &&
          existing &&
          !matchesMintQuoteIdentity(existing, snapshot)
        ) {
          this.logger?.warn('Ignoring mint quote observation with conflicting identity', {
            mintUrl,
            method,
            quoteId: candidate.quoteId,
          });
          return existing;
        }
        return candidate;
      });
    if (
      observation &&
      existingQuote &&
      matchesMintQuoteIdentity(existingQuote, snapshot) &&
      (observation.source === 'http' ||
        quote.amountPaid.greaterThan(existingQuote.amountPaid) ||
        quote.amountIssued.greaterThan(existingQuote.amountIssued)) &&
      confirmsMintQuoteAccounting(candidate, quote, disposition)
    ) {
      this.mintQuoteFreshness.record(quote, observation);
    }
    this.emitMintQuoteUpdatedIfNeeded(quote, remoteStateChanged, defer);
    return quote;
  }

  async recordMintQuoteObservation(
    operation: PendingOrLaterOperation,
    state: MintMethodRemoteState,
    observedAt = Date.now(),
  ): Promise<MintQuote> {
    await this.ensureMintQuoteRecordForOperation(operation);
    const { quote, remoteStateChanged } = await this.resolveAndPersistMintQuoteObservationUnderLock(
      operation,
      (existing) => {
        if (!existing) {
          throw new Error(
            `Cannot record quote observation: mint quote ${operation.quoteId} for ${operation.method} at ${operation.mintUrl} was not found`,
          );
        }
        if (!isStatefulMintQuote(existing)) {
          throw new MintQuoteValidationError(
            `Cannot record legacy quote state for ${operation.method} mint quote ${operation.quoteId}`,
          );
        }
        return applyBolt11MintQuoteStateFallback(existing, state, observedAt);
      },
    );
    this.emitMintQuoteUpdatedIfNeeded(quote, remoteStateChanged);

    return quote;
  }

  async createMeltQuote<M extends MeltMethod>(
    mintUrl: string,
    method: M,
    methodData: MeltMethodInputData<M>,
    unit = DEFAULT_UNIT,
    defer?: DeferPublication,
  ): Promise<MeltQuote<M>> {
    const normalizedUnit = normalizeUnit(unit, { defaultUnit: DEFAULT_UNIT });
    const trusted = await this.mintService.isTrustedMint(mintUrl);
    if (!trusted) {
      throw new UnknownMintError(`Mint ${mintUrl} is not trusted`);
    }

    const normalizedMethodData = normalizeMeltMethodData(methodData);
    if (
      'amountSats' in normalizedMethodData &&
      normalizedMethodData.amountSats !== undefined &&
      normalizedMethodData.amountSats.isZero()
    ) {
      throw new ProofValidationError('Amount must be a positive number');
    }

    await this.mintService.assertMethodUnitSupported(mintUrl, 5, method, normalizedUnit, defer);
    const { wallet } = await this.walletService.getWalletWithActiveKeysetId(
      mintUrl,
      normalizedUnit,
      defer,
    );

    const handler = this.meltHandlerProvider.get(method);
    const quote = await handler.createQuote({
      ...this.buildDeps(),
      mintUrl,
      methodData: normalizedMethodData,
      unit: normalizedUnit,
      wallet,
    });
    if (quote.unit !== normalizedUnit) {
      throw new ProofValidationError(
        `Melt quote ${quote.quoteId} unit ${quote.unit} does not match requested unit ${normalizedUnit}`,
      );
    }

    return (await this.recordMeltQuoteObservation(quote, defer)) as MeltQuote<M>;
  }

  getMeltQuote(mintUrl: string, method: MeltMethod, quoteId: string): Promise<MeltQuote | null> {
    return this.meltQuoteRepository.getMeltQuote(mintUrl, method, quoteId);
  }

  getMeltQuoteById(identity: QuoteIdentity): Promise<MeltQuote | null> {
    return this.meltQuoteRepository.getMeltQuoteById(identity);
  }

  getPendingMeltQuotes(method?: MeltMethod): Promise<MeltQuote[]> {
    return this.meltQuoteRepository.getPendingMeltQuotes(method);
  }

  async refreshMeltQuote(
    mintUrl: string,
    method: MeltMethod,
    quoteId: string,
    defer?: DeferPublication,
  ): Promise<MeltQuote> {
    const existingQuote = await this.meltQuoteRepository.getMeltQuote(mintUrl, method, quoteId);
    if (!existingQuote) {
      throw new Error(`Melt quote ${quoteId} for ${method} at ${mintUrl} was not found`);
    }

    return this.refreshResolvedMeltQuote(existingQuote, defer);
  }

  async refreshMeltQuoteById(identity: QuoteIdentity): Promise<MeltQuote> {
    const existingQuote = await this.meltQuoteRepository.getMeltQuoteById(identity);
    if (!existingQuote) {
      throw new Error(`Melt quote ${identity.quoteId} at ${identity.mintUrl} was not found`);
    }

    return this.refreshResolvedMeltQuote(existingQuote);
  }

  async requireMeltQuoteForPrepare(
    mintUrl: string,
    method: MeltMethod,
    quoteId: string,
    expectedUnit?: string,
  ): Promise<MeltQuote> {
    const quote = await this.meltQuoteRepository.getMeltQuote(mintUrl, method, quoteId);
    if (!quote) {
      throw new Error(`Melt quote ${quoteId} for ${method} at ${mintUrl} was not found`);
    }

    if (expectedUnit && quote.unit !== normalizeUnit(expectedUnit, { defaultUnit: DEFAULT_UNIT })) {
      throw new Error(
        `Melt quote ${quoteId} unit ${quote.unit} does not match requested unit ${expectedUnit}`,
      );
    }

    this.assertMeltQuoteCanPrepare(quote, `melt quote ${quoteId}`);
    return quote;
  }

  async requireMeltQuoteRefForPrepare(ref: MeltQuoteRef): Promise<MeltQuote> {
    const quote = await this.meltQuoteRepository.getMeltQuoteById({
      mintUrl: ref.mintUrl,
      quoteId: ref.quoteId,
    });
    if (!quote) {
      throw new Error(`Melt quote ${ref.quoteId} at ${ref.mintUrl} was not found`);
    }

    if (quote.method !== ref.method) {
      throw new QuoteIdentityConflictError(
        'melt',
        quote.mintUrl,
        quote.quoteId,
        [ref.method, quote.method],
        `Melt quote ${quote.quoteId} at ${quote.mintUrl} resolved to method ${quote.method}, not requested method ${ref.method}`,
      );
    }

    this.assertMeltQuoteCanPrepare(quote, `melt quote ${ref.quoteId}`);
    return quote;
  }

  async loadMeltQuoteSnapshotForOperation(op: InitMeltOperation): Promise<MeltMethodQuoteSnapshot> {
    if (!op.quoteId) {
      throw new Error(`Cannot prepare operation ${op.id}: no melt quote ID is attached`);
    }

    const quote = await this.meltQuoteRepository.getMeltQuote(op.mintUrl, op.method, op.quoteId);
    if (!quote) {
      throw new Error(
        `Cannot prepare operation ${op.id}: melt quote ${op.quoteId} for ${op.method} at ${op.mintUrl} was not found`,
      );
    }

    this.assertMeltQuoteCanPrepare(quote, `operation ${op.id} melt quote ${op.quoteId}`);

    if (quote.unit !== op.unit) {
      throw new Error(
        `Cannot prepare operation ${op.id}: melt quote ${op.quoteId} unit ${quote.unit} does not match requested unit ${op.unit}`,
      );
    }

    return meltQuoteToMethodSnapshot(quote);
  }

  /**
   * Records a canonical melt quote observation and emits `melt-quote:updated` only when storage
   * changed meaningfully.
   */
  async recordMeltQuoteObservation(
    canonicalQuote: MeltQuote,
    defer?: DeferPublication,
  ): Promise<MeltQuote> {
    const observationKey = JSON.stringify([
      normalizeMintUrl(canonicalQuote.mintUrl),
      canonicalQuote.method,
      canonicalQuote.quoteId,
    ]);
    const release = await this.meltQuoteObservationLock.acquire(observationKey);
    let observation: { quote: MeltQuote; remoteQuoteChanged: boolean };
    try {
      // Serialize freshness-only writes with settlement so a refresh cannot overwrite PAID.
      observation = await this.resolveAndPersistMeltQuoteObservation(canonicalQuote);
    } finally {
      release();
    }
    const { quote, remoteQuoteChanged } = observation;
    this.emitMeltQuoteUpdatedIfNeeded(quote, remoteQuoteChanged, defer);
    return quote;
  }

  private async resolveAndPersistMeltQuoteObservation(
    canonicalQuote: MeltQuote,
  ): Promise<{ quote: MeltQuote; remoteQuoteChanged: boolean }> {
    const existing = await this.meltQuoteRepository.getMeltQuote(
      canonicalQuote.mintUrl,
      canonicalQuote.method,
      canonicalQuote.quoteId,
    );

    if (existing?.state === 'PAID') {
      const enrichedQuote = mergePaidMeltQuoteSettlement(existing, canonicalQuote);
      if (enrichedQuote) {
        const persisted = await this.persistCanonicalMeltQuote(enrichedQuote);
        return {
          quote: persisted,
          remoteQuoteChanged: true,
        };
      }

      return {
        quote: existing,
        remoteQuoteChanged: false,
      };
    }

    const remoteQuoteChanged = getMeltQuoteChange(existing, canonicalQuote);
    if (!remoteQuoteChanged && existing) {
      // An unchanged state can still be fresh non-payment evidence for an authorized operation.
      // Persist observation metadata without emitting a duplicate quote update or moving it back.
      const observedAt = canonicalQuote.lastObservedRemoteStateAt;
      if (
        canonicalQuote.lastObservedRemoteState === canonicalQuote.state &&
        observedAt !== undefined &&
        observedAt > (existing.lastObservedRemoteStateAt ?? -1)
      ) {
        const quote = await this.persistCanonicalMeltQuote({
          ...existing,
          lastObservedRemoteState: canonicalQuote.lastObservedRemoteState,
          lastObservedRemoteStateAt: observedAt,
          updatedAt: Math.max(existing.updatedAt, canonicalQuote.updatedAt),
        });
        return { quote, remoteQuoteChanged: false };
      }
      return {
        quote: existing,
        remoteQuoteChanged: false,
      };
    }

    const persisted = await this.persistCanonicalMeltQuote(canonicalQuote);
    return { quote: persisted, remoteQuoteChanged };
  }

  private async persistCanonicalMintQuote(
    repository: MintQuoteRepository,
    canonicalQuote: MintQuote,
  ): Promise<MintQuote> {
    await repository.upsertMintQuote(canonicalQuote);
    return (
      (await repository.getMintQuote(
        canonicalQuote.mintUrl,
        canonicalQuote.method,
        canonicalQuote.quoteId,
      )) ?? canonicalQuote
    );
  }

  private emitMintQuoteUpdatedIfNeeded(
    quote: MintQuote,
    remoteStateChanged: boolean,
    defer?: DeferPublication,
  ): void {
    if (!remoteStateChanged) {
      return;
    }

    publishOrDefer(
      () =>
        this.eventBus.emit('mint-quote:updated', {
          mintUrl: quote.mintUrl,
          method: quote.method,
          quoteId: quote.quoteId,
          quote,
        }),
      defer,
    );
  }

  private async persistCanonicalMeltQuote(canonicalQuote: MeltQuote): Promise<MeltQuote> {
    return this.meltQuoteRepository.upsertMeltQuote(canonicalQuote);
  }

  private emitMeltQuoteUpdatedIfNeeded(
    quote: MeltQuote,
    remoteQuoteChanged: boolean,
    defer?: DeferPublication,
  ): void {
    if (!remoteQuoteChanged) {
      return;
    }

    publishOrDefer(
      () =>
        this.eventBus.emit('melt-quote:updated', {
          mintUrl: quote.mintUrl,
          method: quote.method,
          quoteId: quote.quoteId,
          quote,
        }),
      defer,
    );
  }

  private async assertMintQuoteCapabilities(quote: MintQuote): Promise<void> {
    const amount = getMintQuoteAmount(quote);
    await this.mintService.assertMethodUnitSupported(
      quote.mintUrl,
      4,
      quote.method,
      amount ? { amount, unit: quote.unit } : quote.unit,
    );
  }

  private assertMintQuoteCanPrepare(quote: MintQuote, context: string): void {
    const assessment = assessMintQuoteClaimability(quote);
    if (assessment.status === 'complete') {
      throw new Error(`Cannot prepare ${context}: quote is terminal`);
    }
    if (assessment.status === 'invalid') {
      throw new Error(`Cannot prepare ${context}: quote accounting is invalid`);
    }
  }

  private assertMeltQuoteCanPrepare(quote: MeltQuote, context: string): void {
    if (quote.expiry * 1000 <= Date.now()) {
      throw new Error(`Cannot prepare ${context}: quote is expired`);
    }

    if (quote.state !== 'UNPAID') {
      throw new Error(`Cannot prepare ${context}: quote is ${quote.state}`);
    }
  }

  /** Only a BOLT11 operation has enough information to reconstruct a missing invoice offline. */
  async ensureMintQuoteRecordForOperation(operation: PendingOrLaterOperation): Promise<void> {
    await this.withMintQuoteTransaction(async (repository) => {
      const existing = await repository.getMintQuote(
        operation.mintUrl,
        operation.method,
        operation.quoteId,
      );
      if (existing) return;
      if (operation.method !== 'bolt11') {
        throw new Error(
          `Cannot create canonical quote record from ${operation.method} operation observation`,
        );
      }

      await repository.upsertMintQuote({
        mintUrl: operation.mintUrl,
        method: operation.method,
        quoteId: operation.quoteId,
        quote: operation.quoteId,
        request: operation.request,
        unit: operation.unit,
        amount: operation.amount,
        expiry: operation.expiry,
        pubkey: operation.pubkey,
        state: 'UNPAID',
        reusable: false,
        amountPaid: Amount.zero(),
        amountIssued: Amount.zero(),
        remoteUpdatedAt: null,
        quoteData: {
          amount: operation.amount,
        },
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
      });
    });
  }
}
