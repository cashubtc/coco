import { Amount, type MintQuoteBaseResponse, type MintQuoteState } from '@cashu/cashu-ts';
import { normalizeUnit } from '../amounts.ts';
import type { Logger } from '../logging/Logger.ts';
import {
  HttpResponseError,
  MintOperationError,
  MintQuoteValidationError,
  NetworkError,
} from '../models/Error.ts';
import type { MintMethod, MintMethodQuoteSnapshot } from '../operations/mint/MintMethodHandler.ts';
import { hasSameMintQuoteOwnership } from '../quotes/MintQuoteOwnership.ts';
import { normalizeMintUrl } from '../utils.ts';
import type { MintAdapter } from './MintAdapter.ts';

export interface MintQuoteBatchCapabilities {
  supportsNut29MintQuoteCheck(mintUrl: string, method: MintMethod): Promise<boolean>;
  getNut29MintQuoteCheckLimit(mintUrl: string, method: MintMethod): Promise<number>;
}

export type MintQuotePollingFailureCategory =
  | 'network'
  | 'authentication'
  | 'rate-limit'
  | 'server'
  | 'incompatibility'
  | 'batch-size'
  | 'malformed-response'
  | 'validation';

export interface MintQuotePollingFailure {
  category: MintQuotePollingFailureCategory;
  error: Error;
  responseIndex?: number;
  responseQuoteId?: string;
}

export type MintQuotePollingOutcome =
  | { status: 'updated'; quoteId: string; snapshot: MintMethodQuoteSnapshot }
  | { status: 'failed'; quoteId: string; failure: MintQuotePollingFailure };

export interface MintQuotePollingResult {
  outcomes: MintQuotePollingOutcome[];
  responseFailures: MintQuotePollingFailure[];
}

const definitiveFailures = new Set<MintQuotePollingFailureCategory>([
  'incompatibility',
  'batch-size',
  'malformed-response',
  'validation',
]);

/** Checks one selection per polling turn. Batch downgrades last only for this Coco Session. */
export class MintQuoteBatchPoller {
  private readonly unavailableMethods = new Map<string, Set<MintMethod>>();

  constructor(
    private readonly mintAdapter: MintAdapter,
    private readonly capabilities?: MintQuoteBatchCapabilities,
    private readonly logger?: Logger,
  ) {}

  async getPollingLimit(mintUrl: string, method: MintMethod): Promise<number> {
    const url = normalizeMintUrl(mintUrl);
    if (this.isBatchUnavailable(url, method)) return 1;
    return this.capabilities?.getNut29MintQuoteCheckLimit(url, method) ?? 1;
  }

  clearBatchUnavailable(mintUrl: string): void {
    this.unavailableMethods.delete(normalizeMintUrl(mintUrl));
  }

  private isBatchUnavailable(url: string, method: MintMethod): boolean {
    return this.unavailableMethods.get(url)?.has(method) ?? false;
  }

  private markBatchUnavailable(url: string, method: MintMethod): void {
    const methods = this.unavailableMethods.get(url) ?? new Set<MintMethod>();
    if (methods.has(method)) return;
    methods.add(method);
    this.unavailableMethods.set(url, methods);
    this.logger?.warn('Disabling batch mint quote polling for the Coco Session', {
      mintUrl: url,
      method,
    });
  }

  /** Returns one outcome per selected ID in selection order, without retrying or splitting a batch. */
  async pollMintQuotes(
    mintUrl: string,
    method: MintMethod,
    quoteIds: readonly string[],
  ): Promise<MintQuotePollingResult> {
    if (!quoteIds.length) return { outcomes: [], responseFailures: [] };

    const url = normalizeMintUrl(mintUrl);
    if (method !== 'bolt11' && method !== 'bolt12' && method !== 'onchain') {
      return failedSelection(
        quoteIds,
        'validation',
        new MintQuoteValidationError(`Unsupported built-in mint quote polling method ${method}`),
      );
    }
    const selected = new Set(quoteIds);
    if (selected.size !== quoteIds.length || selected.has('')) {
      return failedSelection(
        quoteIds,
        'validation',
        new MintQuoteValidationError('Mint quote polling requires unique non-empty quote IDs'),
      );
    }

    let useBatch: boolean;
    try {
      useBatch =
        !this.isBatchUnavailable(url, method) &&
        (this.capabilities
          ? await this.capabilities.supportsNut29MintQuoteCheck(url, method)
          : false);
    } catch (error) {
      // A metadata failure says nothing about the batch endpoint.
      return failedSelection(quoteIds, classifyFailure(error), error);
    }
    if (!useBatch && quoteIds.length > 1) {
      return failedSelection(
        quoteIds,
        'incompatibility',
        new MintQuoteValidationError(`NUT-29 quote checks unavailable for ${method} at ${url}`),
      );
    }

    let response: MintMethodQuoteSnapshot[];
    try {
      response = useBatch
        ? await this.mintAdapter.checkMintQuoteBatch(url, method, [...quoteIds])
        : [await this.mintAdapter.checkMintQuote(url, method, quoteIds[0]!)];
    } catch (error) {
      const category = classifyFailure(error);
      if (useBatch && definitiveFailures.has(category)) this.markBatchUnavailable(url, method);
      return failedSelection(quoteIds, category, error);
    }

    if (!Array.isArray(response)) {
      if (useBatch) this.markBatchUnavailable(url, method);
      return failedSelection(
        quoteIds,
        'malformed-response',
        new MintQuoteValidationError('Mint quote batch check returned a non-array response'),
      );
    }

    const result = attributeResponse(method, selected, response);
    const hasDefinitiveBatchFailure =
      result.responseFailures.length > 0 ||
      result.outcomes.some(({ status }) => status === 'failed');
    if (useBatch && hasDefinitiveBatchFailure) this.markBatchUnavailable(url, method);
    return result;
  }
}

function classifyFailure(error: unknown): MintQuotePollingFailureCategory {
  if (error instanceof NetworkError) return 'network';
  if (error instanceof MintOperationError) {
    if (error.code === 11_017) return 'batch-size';
    if (error.code === 31_004) return 'rate-limit';
    if (error.code >= 30_000) return 'authentication';
    return 'validation';
  }
  if (error instanceof HttpResponseError) {
    if (error.status >= 200 && error.status < 300) return 'malformed-response';
    if (error.status === 401 || error.status === 403) return 'authentication';
    if (error.status === 429) return 'rate-limit';
    if (error.status === 404 || error.status === 405 || error.status === 501) {
      return 'incompatibility';
    }
    if (error.status >= 500) return 'server';
  }
  if (error && typeof error === 'object' && 'cause' in error) {
    if (error.cause !== undefined && error.cause !== error) return classifyFailure(error.cause);
  }
  if (error instanceof Error && /auth/i.test(error.name)) return 'authentication';
  return 'validation';
}

function failedSelection(
  quoteIds: readonly string[],
  category: MintQuotePollingFailureCategory,
  error: unknown,
): MintQuotePollingResult {
  const original = error instanceof Error ? error : new Error(String(error));
  return {
    outcomes: quoteIds.map((quoteId) => ({
      status: 'failed',
      quoteId,
      failure: { category, error: original },
    })),
    responseFailures: [],
  };
}

type Candidate = { snapshot: MintMethodQuoteSnapshot; responseIndex: number };

function attributeResponse(
  method: MintMethod,
  selected: ReadonlySet<string>,
  response: MintMethodQuoteSnapshot[],
): MintQuotePollingResult {
  const candidates = new Map<string, Candidate[]>();
  const responseFailures: MintQuotePollingFailure[] = [];
  for (const [responseIndex, snapshot] of response.entries()) {
    const quoteId = snapshot?.quote;
    if (typeof quoteId !== 'string' || !quoteId) {
      responseFailures.push({
        category: 'malformed-response',
        error: new MintQuoteValidationError(
          `Mint quote batch response element ${responseIndex} has no identity`,
        ),
        responseIndex,
      });
    } else if (!selected.has(quoteId)) {
      responseFailures.push({
        category: 'malformed-response',
        error: new MintQuoteValidationError(
          `Mint quote batch response contains unselected quote ${quoteId}`,
        ),
        responseIndex,
        responseQuoteId: quoteId,
      });
    } else {
      const group = candidates.get(quoteId) ?? [];
      group.push({ snapshot, responseIndex });
      candidates.set(quoteId, group);
    }
  }

  const outcomes = Array.from(selected, (quoteId) =>
    resolveCandidates(method, quoteId, candidates.get(quoteId) ?? [], responseFailures),
  );
  return { outcomes, responseFailures };
}

function resolveCandidates(
  method: MintMethod,
  quoteId: string,
  candidates: Candidate[],
  responseFailures: MintQuotePollingFailure[],
): MintQuotePollingOutcome {
  const valid: Candidate[] = [];
  const invalid: MintQuotePollingFailure[] = [];
  for (const { snapshot, responseIndex } of candidates) {
    try {
      valid.push({ snapshot: normalizeSnapshot(method, snapshot), responseIndex });
    } catch (error) {
      invalid.push({
        category: 'validation',
        error:
          error instanceof MintQuoteValidationError
            ? error
            : new MintQuoteValidationError(`${method} mint quote has invalid amount fields`, error),
        responseIndex,
        responseQuoteId: quoteId,
      });
    }
  }

  const [first, ...duplicates] = valid;
  if (!first && invalid.length) {
    const [failure, ...additional] = invalid;
    responseFailures.push(...additional);
    return {
      status: 'failed',
      quoteId,
      failure: { category: 'validation', error: failure!.error, responseQuoteId: quoteId },
    };
  }
  if (
    !first ||
    duplicates.some(({ snapshot }) => !sameSnapshot(method, first.snapshot, snapshot))
  ) {
    const reason = first ? 'contains conflicting duplicates for' : 'is missing';
    return {
      status: 'failed',
      quoteId,
      failure: {
        category: 'malformed-response',
        error: new MintQuoteValidationError(`Mint quote batch response ${reason} quote ${quoteId}`),
        responseQuoteId: quoteId,
      },
    };
  }

  for (const { responseIndex } of duplicates) {
    responseFailures.push({
      category: 'malformed-response',
      error: new MintQuoteValidationError(
        `Mint quote batch response contains duplicate quote ${quoteId}`,
      ),
      responseIndex,
      responseQuoteId: quoteId,
    });
  }
  responseFailures.push(...invalid);
  return { status: 'updated', quoteId, snapshot: first.snapshot };
}

type PollingSnapshot = MintQuoteBaseResponse & { amount?: Amount | null; state?: MintQuoteState };

/** Check the adapter's wire fields without deciding whether the accounting can be applied. */
function normalizeSnapshot(method: MintMethod, snapshot: PollingSnapshot): MintMethodQuoteSnapshot {
  if (
    (snapshot.method !== undefined && snapshot.method !== method) ||
    typeof snapshot.request !== 'string' ||
    !snapshot.request ||
    typeof snapshot.unit !== 'string' ||
    !snapshot.unit.trim() ||
    (snapshot.expiry != null && !Number.isSafeInteger(snapshot.expiry)) ||
    (snapshot.updated_at != null && !Number.isSafeInteger(snapshot.updated_at)) ||
    (snapshot.pubkey != null && typeof snapshot.pubkey !== 'string') ||
    snapshot.amount_paid == null ||
    snapshot.amount_issued == null
  ) {
    throw new MintQuoteValidationError(`${method} mint quote has invalid base fields`);
  }

  const base = {
    ...snapshot,
    method,
    pubkey: snapshot.pubkey ?? undefined,
    updated_at: snapshot.updated_at ?? null,
    amount_paid: Amount.from(snapshot.amount_paid),
    amount_issued: Amount.from(snapshot.amount_issued),
  };
  if (method === 'bolt11') {
    const { state } = snapshot;
    const amount = snapshot.amount == null ? null : Amount.from(snapshot.amount);
    if (
      !amount ||
      amount.isZero() ||
      (state !== 'UNPAID' && state !== 'PAID' && state !== 'ISSUED')
    ) {
      throw new MintQuoteValidationError('BOLT11 mint quote has invalid amount or state');
    }
    return { ...base, amount, state };
  }

  const pubkey = base.pubkey;
  if (!pubkey) throw new MintQuoteValidationError(`${method} mint quote lacks a public key`);
  if (method === 'onchain') return { ...base, pubkey };
  return { ...base, pubkey, amount: snapshot.amount == null ? null : Amount.from(snapshot.amount) };
}

function equalOptionalAmount(left?: Amount | null, right?: Amount | null): boolean {
  if (left == null || right == null) return left == null && right == null;
  return left.equals(right);
}

function sameSnapshot(method: MintMethod, left: PollingSnapshot, right: PollingSnapshot): boolean {
  return (
    left.quote === right.quote &&
    left.request === right.request &&
    normalizeUnit(left.unit) === normalizeUnit(right.unit) &&
    left.expiry === right.expiry &&
    left.updated_at === right.updated_at &&
    hasSameMintQuoteOwnership(method, left.pubkey, right.pubkey) &&
    left.amount_paid.equals(right.amount_paid) &&
    left.amount_issued.equals(right.amount_issued) &&
    (method === 'onchain' || equalOptionalAmount(left.amount, right.amount)) &&
    (method !== 'bolt11' || left.state === right.state)
  );
}
