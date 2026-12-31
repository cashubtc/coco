import type { MeltMethodInputData } from '@core/operations/melt';
import type { MintMethodQuoteImportSnapshot } from '@core/operations/mint';
import { DEFAULT_UNIT, normalizeUnit, parseUnitAmount, type UnitAmountLike } from '../amounts.ts';
import type { MeltQuote } from '../models/MeltQuote';
import type { MintQuote } from '../models/MintQuote';
import type { QuoteIdentity } from '../models/QuoteIdentity';
import type { QuoteLifecycle } from '../quotes/QuoteLifecycle';
import type { DefaultSupportedMeltMethod } from './MeltOpsApi.ts';

export type DefaultSupportedMintQuoteMethod = 'bolt11' | 'onchain' | 'bolt12';

export type CreateMintQuoteInput =
  | {
      mintUrl: string;
      method: 'bolt11';
      amount: UnitAmountLike;
      unit?: string;
      /**
       * By default, lock the quote to a fresh, persisted Wallet key when the mint advertises
       * NUT-20 or the selected output keyset is v3. Set true to require a lock.
       * An explicit false requires eligible legacy outputs before requesting a quote.
       */
      locked?: boolean;
    }
  | {
      mintUrl: string;
      method: 'onchain';
      unit?: string;
    }
  | {
      mintUrl: string;
      method: 'bolt12';
      unit?: string;
      amount?: UnitAmountLike;
      description?: string;
    };

export type ImportMintQuoteInput = {
  /** Mint that issued the existing quote. */
  mintUrl: string;
  /** Existing quote snapshot to persist as canonical quote state. */
  quote: MintMethodQuoteImportSnapshot<'bolt11'>;
  /** Mint method for the quote snapshot. */
  method: 'bolt11';
};

export type ListPendingMintQuotesInput = {
  method?: DefaultSupportedMintQuoteMethod;
};

export type CreateMeltQuoteInput<
  TSupported extends DefaultSupportedMeltMethod = DefaultSupportedMeltMethod,
> = {
  [M in TSupported]: {
    mintUrl: string;
    method: M;
    methodData: MeltMethodInputData<M>;
    unit?: string;
  };
}[TSupported];

export type ListPendingMeltQuotesInput = {
  method?: DefaultSupportedMeltMethod;
};

export class MintQuoteApi {
  constructor(private readonly quoteLifecycle: QuoteLifecycle) {}

  async create(input: CreateMintQuoteInput): Promise<MintQuote> {
    if (input.method === 'bolt11') {
      const parsed = parseUnitAmount(input.amount, { explicitUnit: input.unit });
      return this.quoteLifecycle.createMintQuote(input.mintUrl, input.method, {
        amount: parsed,
        ...(input.locked !== undefined ? { locked: input.locked } : {}),
      });
    }

    if (input.method === 'bolt12') {
      const parsed =
        input.amount !== undefined
          ? parseUnitAmount(input.amount, { explicitUnit: input.unit })
          : undefined;
      const unit = parsed?.unit ?? normalizeUnit(input.unit, { defaultUnit: DEFAULT_UNIT });
      const createQuoteData =
        parsed === undefined
          ? { unit, description: input.description }
          : { unit, amount: parsed, description: input.description };
      return this.quoteLifecycle.createMintQuote(input.mintUrl, input.method, createQuoteData);
    }

    return this.quoteLifecycle.createMintQuote(input.mintUrl, input.method, {
      unit: normalizeUnit(input.unit, { defaultUnit: DEFAULT_UNIT }),
    });
  }

  get(input: QuoteIdentity): Promise<MintQuote | null> {
    return this.quoteLifecycle.getMintQuoteById(input);
  }

  import(input: ImportMintQuoteInput): Promise<MintQuote> {
    return this.quoteLifecycle.importMintQuote(input.mintUrl, input.method, input.quote);
  }

  listPending(input: ListPendingMintQuotesInput = {}): Promise<MintQuote[]> {
    return this.quoteLifecycle.getPendingMintQuotes(input.method);
  }

  /** Always contact the mint. A valid reply can verify reusable accounting even if nothing changed. */
  refresh(input: QuoteIdentity): Promise<MintQuote> {
    return this.quoteLifecycle.refreshMintQuoteById(input);
  }
}

export class MeltQuoteApi {
  constructor(private readonly quoteLifecycle: QuoteLifecycle) {}

  create<M extends DefaultSupportedMeltMethod>(
    input: CreateMeltQuoteInput<M>,
  ): Promise<MeltQuote<M>> {
    return this.quoteLifecycle.createMeltQuote(
      input.mintUrl,
      input.method,
      input.methodData,
      input.unit,
    );
  }

  get(input: QuoteIdentity): Promise<MeltQuote | null> {
    return this.quoteLifecycle.getMeltQuoteById(input);
  }

  listPending(input: ListPendingMeltQuotesInput = {}): Promise<MeltQuote[]> {
    return this.quoteLifecycle.getPendingMeltQuotes(input.method);
  }

  /**
   * Returns the canonical quote after recording the mint's response. Background settlement can
   * still be running. Await `ops.melt.refresh(operationId)` for the operation and proof updates.
   */
  refresh(input: QuoteIdentity): Promise<MeltQuote> {
    return this.quoteLifecycle.refreshMeltQuoteById(input);
  }
}

/**
 * API for durable canonical quote state.
 *
 * Quote rows are not value movements and are separate from operation history.
 */
export class QuoteApi {
  readonly mint: MintQuoteApi;
  readonly melt: MeltQuoteApi;

  constructor(quoteLifecycle: QuoteLifecycle) {
    this.mint = new MintQuoteApi(quoteLifecycle);
    this.melt = new MeltQuoteApi(quoteLifecycle);
  }
}
