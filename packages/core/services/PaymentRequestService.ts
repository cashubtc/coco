import type { Logger } from '@core/logging';
import {
  Amount,
  JSONInt,
  PaymentRequest,
  PaymentRequestTransportType,
  type NUT10Option,
  type P2PKOptions,
  type Token,
} from '@cashu/cashu-ts';
import { normalizeMintUrl, normalizeMintUrls, normalizePaymentRequestMints } from '../utils.ts';
import { PaymentRequestError } from '../models/Error';
import type { BalanceQueries } from '../proofs/BalanceQueries.ts';
import type { MintService } from '../services/MintService.ts';
import type {
  CreateSendOperationOptions,
  P2pkSendOptions,
  PendingSendOperation,
  PreparedSendOperation,
  SendOperationService,
} from '../operations/send';
import {
  DEFAULT_UNIT,
  normalizeUnit,
  parseUnitAmount,
  type UnitAmount,
  type UnitAmountLike,
} from '../amounts.ts';

type InbandPaymentRequestTransport = { type: 'inband' };
type HttpPaymentRequestTransport = { type: 'http'; url: string };
type NostrPaymentRequestTransport = {
  type: 'nostr';
  target: string;
  tags?: string[][];
};
type PaymentRequestTransport =
  | InbandPaymentRequestTransport
  | HttpPaymentRequestTransport
  | NostrPaymentRequestTransport;

/**
 * A NUT-18 payment request spending condition that was successfully normalized
 * as a NUT-11 P2PK lock by cashu-ts.
 */
export type PaymentRequestP2pkRequirement = {
  /** The supported NUT-10 spending condition kind. */
  kind: 'P2PK';
  /** Normalized NUT-11 P2PK options used when preparing locked outputs. */
  options: P2pkSendOptions;
  /** Original NUT-10 option carried by the payment request. */
  rawNut10: NUT10Option;
};

/**
 * Diagnostic for a payment request that carries a NUT-10 kind Coco cannot pay
 * yet. Parse returns this value with no payable mints; prepare rejects before
 * initializing a send operation.
 */
export type PaymentRequestUnsupportedSpendingCondition = {
  kind: 'unsupported';
  /** Unsupported NUT-10 kind, for example HTLC. */
  nut10Kind: string;
  /** Human-readable reason suitable for surfacing to callers. */
  reason: string;
  /** Original NUT-10 option carried by the payment request. */
  rawNut10: NUT10Option;
};

/**
 * Diagnostic for a payment request whose NUT-10 option is present but cannot
 * be normalized by cashu-ts. Parse returns this value with no payable mints;
 * prepare rejects before initializing a send operation.
 */
export type PaymentRequestMalformedSpendingCondition = {
  kind: 'malformed';
  /** NUT-10 kind that failed normalization. */
  nut10Kind: string;
  /** Human-readable normalization failure reason. */
  reason: string;
  /** Original malformed NUT-10 option carried by the payment request. */
  rawNut10: NUT10Option;
};

/**
 * Spending-condition requirement or diagnostic exposed on resolved payment
 * requests. Absence means the request has no NUT-10 spending condition.
 */
export type PaymentRequestSpendingConditionRequirement =
  | {
      kind: 'P2PK';
      /** Normalized P2PK requirement that prepare will encode into outputs. */
      p2pk: PaymentRequestP2pkRequirement;
    }
  | PaymentRequestUnsupportedSpendingCondition
  | PaymentRequestMalformedSpendingCondition;

type ResolvedPaymentRequest = {
  paymentRequest: PaymentRequest;
  payableMints: string[];
  allowedMints: string[];
  /** Receiver's net target after redemption input fees, including for caller-chosen amounts. */
  amount?: Amount;
  unit: string;
  transport: PaymentRequestTransport;
  spendingCondition?: PaymentRequestSpendingConditionRequirement;
};

export type PreparedPaymentRequest = {
  /** Gross outgoing value in amount; fee is the separate payer-side preparation cost. */
  sendOperation: PreparedSendOperation;
  request: ResolvedPaymentRequest;
};

export type InbandPaymentRequestExecutionResult = {
  type: 'inband';
  token: Token;
  operation: PendingSendOperation;
  request: ResolvedPaymentRequest;
};

export type HttpPaymentRequestExecutionResult = {
  type: 'http';
  response: Response;
  operation: PendingSendOperation;
  request: ResolvedPaymentRequest;
};

export type PaymentRequestExecutionResult =
  | InbandPaymentRequestExecutionResult
  | HttpPaymentRequestExecutionResult;

type InbandTransport = InbandPaymentRequestTransport;
type HttpTransport = HttpPaymentRequestTransport;
type NostrTransport = NostrPaymentRequestTransport;
type Transport = PaymentRequestTransport;

export type {
  ResolvedPaymentRequest,
  InbandPaymentRequestTransport,
  HttpPaymentRequestTransport,
  NostrPaymentRequestTransport,
  PaymentRequestTransport,
  InbandTransport,
  HttpTransport,
  NostrTransport,
  Transport,
};

export class PaymentRequestService {
  private readonly sendOperationService: SendOperationService;
  private readonly balanceQueries: BalanceQueries;
  private readonly mintService: MintService;
  private readonly logger?: Logger;

  constructor(
    sendOperationService: SendOperationService,
    balanceQueries: BalanceQueries,
    mintService: MintService,
    logger?: Logger,
  ) {
    this.sendOperationService = sendOperationService;
    this.balanceQueries = balanceQueries;
    this.mintService = mintService;
    this.logger = logger;
  }

  /**
   * Parse and validate a payment request.
   * @param paymentRequest - The payment request to process
   * @param options.amount - Amount the caller intends to pay. It only selects `payableMints`, which
   * otherwise ignores an amountless request's real cost; `prepare()` still takes the amount to pay.
   * It is parsed here because a bare amount uses the unit encoded in the request.
   * @returns The resolved payment request
   * @throws PaymentRequestError if the request is locked only with `nutroot`, which Coco cannot pay
   */
  async parse(
    paymentRequest: string,
    options: { amount?: UnitAmountLike } = {},
  ): Promise<ResolvedPaymentRequest> {
    const decodedPaymentRequest = await this.readPaymentRequest(paymentRequest);
    this.assertLockIsPayable(decodedPaymentRequest);
    const transport = this.getPaymentRequestTransport(decodedPaymentRequest);
    const unit = normalizeUnit(decodedPaymentRequest.unit, { defaultUnit: DEFAULT_UNIT });
    const spendingCondition = this.resolveSpendingCondition(decodedPaymentRequest);
    const intent =
      options.amount === undefined
        ? undefined
        : this.validateAmount(
            { amount: decodedPaymentRequest.amount, unit },
            parseUnitAmount(options.amount, { defaultUnit: unit, explicitUnit: unit }),
          );
    const payableMints = await this.findMatchingMints(
      decodedPaymentRequest,
      unit,
      spendingCondition,
      intent?.amount,
    );
    const allowedMints = decodedPaymentRequest.mints ?? [];
    return {
      paymentRequest: decodedPaymentRequest,
      payableMints,
      allowedMints,
      amount: decodedPaymentRequest.amount,
      unit,
      transport,
      spendingCondition,
    };
  }

  /**
   * Prepare a payment request for execution.
   * @throws PaymentRequestError if the request is locked only with `nutroot` or specifies
   * `supportedMethods` (`sm`), which Coco cannot pay or price yet
   */
  async prepare(
    request: ResolvedPaymentRequest,
    options: { mintUrl: string; amount?: UnitAmount },
  ): Promise<PreparedPaymentRequest> {
    const { amount } = options;
    const mintUrl = normalizeMintUrl(options.mintUrl);
    this.assertLockIsPayable(request.paymentRequest);
    if (this.hasUnsupportedMethodRequirements(request.paymentRequest)) {
      throw new PaymentRequestError(
        'Payment request specifies supported payment methods (sm), which Coco cannot validate or price yet',
      );
    }
    // Callers can retain a resolved request across a Wallet upgrade.
    const allowedMints = normalizeMintUrls(request.allowedMints);
    const payableMints = normalizeMintUrls(request.payableMints);
    const paymentRequest = normalizePaymentRequestMints(request.paymentRequest);
    if (
      allowedMints !== request.allowedMints ||
      payableMints !== request.payableMints ||
      paymentRequest !== request.paymentRequest
    ) {
      request = { ...request, allowedMints, payableMints, paymentRequest };
    }
    this.validateMint(mintUrl, allowedMints);
    const finalAmount = this.validateAmount(request, amount);
    const preparedRequest = await this.resolvePreparedRequest(request, finalAmount);
    const sendOptions = await this.resolveSendOptions(preparedRequest, mintUrl);
    this.logger?.debug('Preparing payment request transaction', { mintUrl, amount: finalAmount });
    const initSend = await this.sendOperationService.init(mintUrl, finalAmount, sendOptions);
    const preparedSend = await this.sendOperationService.prepare(initSend, {
      coverReceiverFees: true,
    });
    this.logger?.debug('Payment request transaction prepared', { mintUrl, amount: finalAmount });
    return { sendOperation: preparedSend, request: preparedRequest };
  }

  /**
   * Execute a prepared payment request.
   */
  async execute(transaction: PreparedPaymentRequest): Promise<PaymentRequestExecutionResult> {
    switch (transaction.request.transport.type) {
      case 'inband': {
        this.logger?.debug('Creating inband payment request token', {
          mintUrl: transaction.sendOperation.mintUrl,
          amount: transaction.request.amount,
        });
        const { operation, token } = await this.sendOperationService.execute(
          transaction.sendOperation,
        );
        return {
          type: 'inband',
          token,
          operation,
          request: transaction.request,
        };
      }
      case 'http': {
        this.logger?.debug('Handling HTTP payment request', {
          mintUrl: transaction.sendOperation.mintUrl,
          amount: transaction.request.amount,
          url: transaction.request.transport.url,
        });
        const { operation, token } = await this.sendOperationService.execute(
          transaction.sendOperation,
        );
        const response = await fetch(transaction.request.transport.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSONInt.stringify(token),
        });
        this.logger?.debug('HTTP payment request completed', {
          mintUrl: transaction.sendOperation.mintUrl,
          amount: transaction.request.amount,
          url: transaction.request.transport.url,
          status: response.status,
        });
        return {
          type: 'http',
          response,
          operation,
          request: transaction.request,
        };
      }
      case 'nostr': {
        const error = new PaymentRequestError(
          'Nostr payment request execution requires a transport plugin',
        );
        try {
          await this.sendOperationService.rollback(
            transaction.sendOperation.id,
            'Nostr payment request execution requires a transport plugin',
          );
        } catch (cause) {
          this.logger?.error('Failed to roll back Nostr payment request send operation', {
            operationId: transaction.sendOperation.id,
            cause,
          });
          throw new PaymentRequestError(
            'Nostr payment request execution requires a transport plugin; rollback failed',
            cause,
          );
        }
        throw error;
      }
    }
  }

  private async readPaymentRequest(paymentRequest: string): Promise<PaymentRequest> {
    this.logger?.debug('Reading payment request', { paymentRequest });
    const decodedPaymentRequest = PaymentRequest.fromEncodedRequest(paymentRequest);
    // Requests already shared before the Wallet upgrade can still contain legacy aliases.
    if (decodedPaymentRequest.mints) {
      decodedPaymentRequest.mints = decodedPaymentRequest.mints.map(normalizeMintUrl);
    }
    this.logger?.info('Payment request decoded', {
      decodedPaymentRequest,
    });
    return decodedPaymentRequest;
  }

  /**
   * Coco locks a payment only through the request's NUT-10 option. A request that carries a
   * `nutroot` lock and no NUT-10 lock cannot be satisfied, so refuse it instead of paying with
   * unlocked proofs. A request that carries both is paid through its NUT-10 lock.
   */
  private assertLockIsPayable(paymentRequest: PaymentRequest): void {
    if (paymentRequest.nutroot && !paymentRequest.nut10) {
      throw new PaymentRequestError(
        'Payment request is locked only with nutroot, which Coco cannot pay yet',
      );
    }
  }

  private hasUnsupportedMethodRequirements(paymentRequest: PaymentRequest): boolean {
    return Boolean(paymentRequest.supportedMethods?.length);
  }

  private validateMint(mintUrl: string, mints?: string[]): void {
    if (mints && mints.length > 0 && !mints.includes(mintUrl)) {
      throw new PaymentRequestError(
        `Mint ${mintUrl} is not in the allowed mints list: ${mints.join(', ')}`,
      );
    }
  }

  private getPaymentRequestTransport(pr: PaymentRequest): PaymentRequestTransport {
    if (!pr.transport || (Array.isArray(pr.transport) && pr.transport.length === 0)) {
      return { type: 'inband' };
    }
    if (!Array.isArray(pr.transport)) {
      throw new PaymentRequestError('Malformed payment request: Invalid transport');
    }
    const httpTransport = pr.transport.find((t) => t.type === PaymentRequestTransportType.POST);
    if (httpTransport) {
      return { type: 'http', url: httpTransport.target };
    }
    const nostrTransport = pr.transport.find((t) => t.type === PaymentRequestTransportType.NOSTR);
    if (nostrTransport) {
      return {
        type: 'nostr',
        target: nostrTransport.target,
        tags: nostrTransport.tags,
      };
    }
    const supportedTypes = pr.transport.map((t) => t.type).join(', ');
    throw new PaymentRequestError(
      'Unsupported transport type. Only HTTP POST and Nostr are supported, found: ' +
        supportedTypes,
    );
  }

  private async findMatchingMints(
    paymentRequest: PaymentRequest,
    unit: string,
    spendingCondition?: PaymentRequestSpendingConditionRequirement,
    amount: Amount = paymentRequest.amount ?? Amount.zero(),
  ): Promise<string[]> {
    if (
      this.hasUnsupportedMethodRequirements(paymentRequest) ||
      (spendingCondition &&
        (spendingCondition.kind === 'unsupported' || spendingCondition.kind === 'malformed'))
    ) {
      return [];
    }

    const normalizedUnit = normalizeUnit(unit, { defaultUnit: DEFAULT_UNIT });
    const balances = await this.balanceQueries.getBalancesByMint({
      trustedOnly: true,
      units: [normalizedUnit],
    });
    const mintRequirement = paymentRequest.mints;
    const matchingMints: string[] = [];
    for (const [mintUrl, balance] of Object.entries(balances)) {
      if (
        balance.spendable.greaterThanOrEqual(amount) &&
        (!mintRequirement || mintRequirement.includes(mintUrl))
      ) {
        if (spendingCondition?.kind === 'P2PK') {
          try {
            if (!(await this.mintService.supportsNut(mintUrl, 11))) {
              continue;
            }
          } catch (cause) {
            this.logger?.warn(
              'Skipping mint for P2PK payment request because NUT-11 support could not be verified',
              { mintUrl, cause },
            );
            continue;
          }
        }
        matchingMints.push(mintUrl);
      }
    }
    return matchingMints;
  }

  private resolveSpendingCondition(
    paymentRequest: PaymentRequest,
  ): PaymentRequestSpendingConditionRequirement | undefined {
    const rawNut10 = paymentRequest.nut10;
    if (!rawNut10) {
      return undefined;
    }

    const nut10Kind = this.getNut10Kind(rawNut10);
    if (nut10Kind !== 'P2PK') {
      return {
        kind: 'unsupported',
        nut10Kind,
        reason: `Unsupported NUT-10 spending condition '${nut10Kind}'`,
        rawNut10,
      };
    }

    try {
      const options = paymentRequest.toP2PKOptions();
      if (!options) {
        return {
          kind: 'malformed',
          nut10Kind,
          reason: 'NUT-10 P2PK spending condition could not be normalized',
          rawNut10,
        };
      }

      return {
        kind: 'P2PK',
        p2pk: {
          kind: 'P2PK',
          options: this.requireP2pkOnlyOptions(options),
          rawNut10,
        },
      };
    } catch (error) {
      return {
        kind: 'malformed',
        nut10Kind,
        reason: error instanceof Error ? error.message : String(error),
        rawNut10,
      };
    }
  }

  private getNut10Kind(nut10: NUT10Option): string {
    const compact = nut10 as NUT10Option & { k?: unknown };
    if (typeof nut10.kind === 'string' && nut10.kind.length > 0) {
      return nut10.kind;
    }
    if (typeof compact.k === 'string' && compact.k.length > 0) {
      return compact.k;
    }
    return 'unknown';
  }

  private async resolveSendOptions(
    request: ResolvedPaymentRequest,
    mintUrl: string,
  ): Promise<CreateSendOperationOptions | undefined> {
    const spendingCondition = request.spendingCondition;
    if (!spendingCondition) {
      return undefined;
    }

    if (spendingCondition.kind === 'unsupported') {
      throw new PaymentRequestError(
        `Unsupported NUT-10 spending condition '${spendingCondition.nut10Kind}'`,
      );
    }

    if (spendingCondition.kind === 'malformed') {
      this.throwMalformedSpendingCondition(spendingCondition, request.paymentRequest);
    }

    const options = this.normalizeP2pkOptionsForPrepare(request.paymentRequest);

    try {
      await this.mintService.assertNutSupported(mintUrl, 11, 'payment request P2PK');
    } catch (cause) {
      throw new PaymentRequestError(
        `Mint ${mintUrl} does not support NUT-11 required by payment request P2PK`,
        cause,
      );
    }

    return {
      method: 'p2pk',
      methodData: { options },
    };
  }

  private normalizeP2pkOptionsForPrepare(paymentRequest: PaymentRequest): P2pkSendOptions {
    try {
      const options = paymentRequest.toP2PKOptions();
      if (!options) {
        throw new PaymentRequestError('NUT-10 P2PK spending condition could not be normalized');
      }
      return this.requireP2pkOnlyOptions(options);
    } catch (cause) {
      throw new PaymentRequestError('Malformed NUT-10 P2PK spending condition', cause);
    }
  }

  private requireP2pkOnlyOptions(options: P2PKOptions): P2pkSendOptions {
    if (options.kind !== 'P2PK') {
      throw new PaymentRequestError('P2PK payment requests cannot include hashlock/HTLC options');
    }
    const { kind: _kind, data, pubkeys, ...conditions } = options;
    return {
      pubkey: pubkeys?.length ? [data, ...pubkeys] : data,
      ...conditions,
    };
  }

  private throwMalformedSpendingCondition(
    spendingCondition: PaymentRequestMalformedSpendingCondition,
    paymentRequest: PaymentRequest,
  ): never {
    const message =
      `Malformed NUT-10 spending condition '${spendingCondition.nut10Kind}': ` +
      spendingCondition.reason;

    if (spendingCondition.nut10Kind === 'P2PK') {
      try {
        this.normalizeP2pkOptionsForPrepare(paymentRequest);
      } catch (cause) {
        throw new PaymentRequestError(message, cause);
      }
    }

    throw new PaymentRequestError(message);
  }

  private validateAmount(
    request: Pick<ResolvedPaymentRequest, 'amount' | 'unit'>,
    amount?: UnitAmount,
  ): UnitAmount {
    const providedAmount = amount?.amount;
    if (amount) {
      if (normalizeUnit(amount.unit) !== request.unit) {
        throw new PaymentRequestError(
          `Unit mismatch: request specifies ${request.unit} but ${amount.unit} was provided`,
        );
      }
    }
    if (request.amount && providedAmount && !request.amount.equals(providedAmount)) {
      throw new PaymentRequestError(
        `Amount mismatch: request specifies ${request.amount} but ${providedAmount} was provided`,
      );
    }
    const finalAmount = request.amount ?? providedAmount;
    if (!finalAmount) {
      throw new PaymentRequestError('Amount is required but was not provided');
    }
    return { amount: finalAmount, unit: request.unit };
  }

  private async resolvePreparedRequest(
    request: ResolvedPaymentRequest,
    intent: UnitAmount,
  ): Promise<ResolvedPaymentRequest> {
    const amount = intent.amount;
    const amountUnchanged = request.amount?.equals(amount) === true;
    if (amountUnchanged && !request.paymentRequest.nut10 && !request.spendingCondition) {
      return request;
    }

    const paymentRequest = amountUnchanged
      ? request.paymentRequest
      : new PaymentRequest({
          ...request.paymentRequest,
          amount,
          unit: request.unit,
        });
    const spendingCondition = this.resolveSpendingCondition(paymentRequest);
    const payableMints = await this.findMatchingMints(
      paymentRequest,
      request.unit,
      spendingCondition,
    );

    return {
      ...request,
      amount,
      unit: request.unit,
      payableMints,
      paymentRequest,
      spendingCondition,
    };
  }
}
