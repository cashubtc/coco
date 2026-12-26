import { Amount, RateLimitError } from '@cashu/cashu-ts';
import { bytesToHex } from '@noble/curves/utils.js';
import { describe, it, beforeEach, expect, mock, type Mock } from 'bun:test';
import { OutputData, type MintQuoteBolt11Response, type Proof, type Wallet } from '@cashu/cashu-ts';
import { MintBolt11Handler } from '../../infra/handlers/mint/MintBolt11Handler';
import {
  MintOperationError,
  MintQuoteKeyError,
  MintQuoteValidationError,
  ProofValidationError,
} from '../../models/Error';
import { EventBus } from '../../events/EventBus';
import type { CoreEvents } from '../../events/types';
import type {
  CreateMintQuoteContext,
  ExecuteContext,
  PendingContext,
  RecoverExecutingContext,
  FetchRemoteMintQuoteContext,
} from '../../operations/mint';
import { serializeOutputData } from '../../utils';
import type { WalletService } from '../../services/WalletService';
import type { MintService } from '../../services/MintService';
import type { MintAdapter } from '../../infra';
import type { ProofRepository } from '../../repositories';
import type { Logger } from '../../logging/Logger';
import type { KeyRingService } from '../../services/KeyRingService';

describe('MintBolt11Handler', () => {
  const mintUrl = 'https://mint.test';
  const quoteId = 'quote-1';
  const keysetId = 'keyset-1';
  const quotePubkey = `02${'11'.repeat(32)}`;
  const quoteSecretKey = new Uint8Array(32).fill(7);

  let handler: MintBolt11Handler;
  let wallet: Wallet;
  let mintAdapter: MintAdapter;
  let restoreOutputs: Mock<() => Promise<Proof[]>>;
  let proofRepository: ProofRepository;
  let walletService: WalletService;
  let mintService: MintService;
  let eventBus: EventBus<CoreEvents>;
  let logger: Logger;
  let keyRingService: KeyRingService;

  const outputData = serializeOutputData({
    keep: [
      new OutputData(
        {
          amount: Amount.from(6),
          id: keysetId,
          B_: 'B_out_1',
        },
        BigInt(1),
        new TextEncoder().encode('out-1'),
      ),
      new OutputData(
        {
          amount: Amount.from(4),
          id: keysetId,
          B_: 'B_out_2',
        },
        BigInt(2),
        new TextEncoder().encode('out-2'),
      ),
    ],
    send: [],
  });

  const operation = {
    id: 'op-1',
    state: 'init' as const,
    mintUrl,
    amount: Amount.from(10),
    unit: 'sat',
    method: 'bolt11' as const,
    methodData: {},
    quoteId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const quote: MintQuoteBolt11Response = {
    quote: quoteId,
    request: 'lnbc1test',
    method: 'bolt11',
    amount: Amount.from(10),
    amount_paid: Amount.from(10),
    amount_issued: Amount.zero(),
    updated_at: null,
    unit: 'sat',
    expiry: Math.floor(Date.now() / 1000) + 3600,
    state: 'PAID',
  };

  const executingOperation = {
    ...operation,
    state: 'executing' as const,
    quoteId,
    request: quote.request,
    expiry: quote.expiry,
    outputData,
  };

  const buildCreateQuoteContext = (): CreateMintQuoteContext<'bolt11'> => ({
    mintUrl,
    activeKeysetId: keysetId,
    createQuoteData: { amount: { amount: Amount.from(10), unit: 'sat' }, locked: false },
    wallet,
    mintAdapter,
    proofRepository,
    walletService,
    mintService,
    eventBus,
    logger,
  });

  const buildFetchRemoteQuoteContext = (): FetchRemoteMintQuoteContext<'bolt11'> => ({
    quote: {
      mintUrl,
      method: 'bolt11',
      quoteId,
      quote: quoteId,
      request: quote.request,
      unit: quote.unit,
      amount: quote.amount,
      expiry: quote.expiry,
      state: quote.state,
      reusable: false,
      amountPaid: quote.state === 'UNPAID' ? Amount.zero() : quote.amount,
      amountIssued: quote.state === 'ISSUED' ? quote.amount : Amount.zero(),
      remoteUpdatedAt: quote.updated_at ?? null,
      quoteData: {
        amount: quote.amount,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    mintAdapter,
    proofRepository,
    walletService,
    mintService,
    eventBus,
    logger,
  });

  const buildRecoverContext = (): RecoverExecutingContext<'bolt11'> => ({
    operation: executingOperation,
    wallet,
    localClaimabilityFacts: {
      finalizedAmount: Amount.zero(),
      reservedAmount: Amount.zero(),
    },
    mintAdapter,
    logger,
    restoreOutputs,
    recordQuoteSnapshot: mock(async () => {}),
  });

  const buildExecuteContext = (
    operationOverride: ExecuteContext<'bolt11'>['operation'] = executingOperation,
  ): ExecuteContext<'bolt11'> => ({
    operation: operationOverride,
    wallet,
    mintAdapter,
    logger,
  });

  const buildPendingContext = (): PendingContext<'bolt11'> => ({
    operation: {
      ...executingOperation,
      state: 'pending',
    },
    mintAdapter,
    logger,
  });

  beforeEach(() => {
    keyRingService = {
      generateMintQuoteKeyPair: mock(async () => ({
        publicKeyHex: quotePubkey,
        secretKey: quoteSecretKey,
        purpose: 'nut20_mint_quote' as const,
      })),
      getMintQuoteKeyPair: mock(async () => ({
        publicKeyHex: quotePubkey,
        secretKey: quoteSecretKey,
        purpose: 'nut20_mint_quote' as const,
      })),
    } as unknown as KeyRingService;
    handler = new MintBolt11Handler(keyRingService);

    wallet = {
      createMintQuote: mock(async () => quote),
      createMintQuoteBolt11: mock(async () => ({ ...quote, pubkey: quotePubkey })),
      mintProofs: mock(async () => {
        throw new MintOperationError(20007, 'Quote expired');
      }),
    } as unknown as Wallet;

    mintAdapter = {
      checkMintQuote: mock(async (): Promise<MintQuoteBolt11Response> => quote),
    } as unknown as MintAdapter;

    restoreOutputs = mock(async (): Promise<Proof[]> => []);

    proofRepository = {} as ProofRepository;
    walletService = {} as WalletService;
    mintService = {
      assertNutSupported: mock(async () => {}),
    } as unknown as MintService;
    eventBus = new EventBus<CoreEvents>();
    logger = {
      info: mock(() => {}),
      warn: mock(() => {}),
    } as unknown as Logger;
  });

  describe('quotes', () => {
    it('creates an explicitly unlocked BOLT11 mint quote through the wallet', async () => {
      const result = await handler.createQuote(buildCreateQuoteContext());

      expect(wallet.createMintQuote).toHaveBeenCalledWith('bolt11', { amount: 10n });
      expect(result.quoteId).toBe(quoteId);
      expect(result.method).toBe('bolt11');
    });

    it('rejects a direct unlocked request on a v3 keyset before touching the wallet or keyring', async () => {
      await expect(
        handler.createQuote({
          ...buildCreateQuoteContext(),
          activeKeysetId: `02${'ab'.repeat(32)}`,
        }),
      ).rejects.toBeInstanceOf(ProofValidationError);
      expect(wallet.createMintQuote).not.toHaveBeenCalled();
      expect(wallet.createMintQuoteBolt11).not.toHaveBeenCalled();
      expect(keyRingService.generateMintQuoteKeyPair).not.toHaveBeenCalled();
      expect(keyRingService.getMintQuoteKeyPair).not.toHaveBeenCalled();
    });

    it('fetches a remote BOLT11 mint quote through the mint adapter', async () => {
      const result = await handler.fetchRemoteQuote(buildFetchRemoteQuoteContext());

      expect(mintAdapter.checkMintQuote).toHaveBeenCalledWith(mintUrl, 'bolt11', quoteId);
      expect(result.quoteId).toBe(quoteId);
      expect(result.method).toBe('bolt11');
    });

    it('creates an explicitly locked BOLT11 quote with a fresh persisted key', async () => {
      const result = await handler.createQuote({
        ...buildCreateQuoteContext(),
        createQuoteData: {
          amount: { amount: Amount.from(10), unit: 'sat' },
          locked: true,
        },
      });

      expect(mintService.assertNutSupported).toHaveBeenCalledWith(
        mintUrl,
        20,
        'locked BOLT11 mint quote',
        undefined,
      );
      expect(keyRingService.generateMintQuoteKeyPair).toHaveBeenCalledTimes(1);
      expect(wallet.createMintQuoteBolt11).toHaveBeenCalledWith(Amount.from(10), quotePubkey);
      expect(result.pubkey).toBe(quotePubkey);
      expect((wallet.createMintQuote as Mock<any>).mock.calls).toHaveLength(0);
    });

    it('rejects an owned public key on an explicitly unlocked request', async () => {
      const ctx = buildCreateQuoteContext();
      await expect(
        handler.createQuote({
          ...ctx,
          createQuoteData: { ...ctx.createQuoteData, locked: false, ownedPubkey: quotePubkey },
        }),
      ).rejects.toBeInstanceOf(MintQuoteValidationError);
      expect(wallet.createMintQuote).not.toHaveBeenCalled();
      expect(wallet.createMintQuoteBolt11).not.toHaveBeenCalled();
    });

    it('rejects an owned locking key before remote creation when it is not persisted', async () => {
      (keyRingService.getMintQuoteKeyPair as Mock<any>).mockResolvedValueOnce(null);

      const error = await handler
        .createQuote({
          ...buildCreateQuoteContext(),
          createQuoteData: {
            amount: { amount: Amount.from(10), unit: 'sat' },
            ownedPubkey: quotePubkey,
          },
        })
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(MintQuoteKeyError);
      expect(error.message).toContain('Missing NUT-20 mint quote key');

      expect(mintService.assertNutSupported).toHaveBeenCalledWith(
        mintUrl,
        20,
        'locked BOLT11 mint quote',
        undefined,
      );
      expect(wallet.createMintQuoteBolt11).not.toHaveBeenCalled();
    });

    it('rejects a locked quote whose returned public key does not match the persisted key', async () => {
      (wallet.createMintQuoteBolt11 as Mock<any>).mockResolvedValueOnce({
        ...quote,
        pubkey: `03${'22'.repeat(32)}`,
      });

      const error = await handler
        .createQuote({
          ...buildCreateQuoteContext(),
          createQuoteData: {
            amount: { amount: Amount.from(10), unit: 'sat' },
            locked: true,
          },
        })
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(MintQuoteValidationError);
      expect(error.message).toBe(
        'Mint returned a BOLT11 quote with an unexpected NUT-20 public key',
      );
    });

    it('rejects an unlocked quote whose returned amount differs from the request', async () => {
      (wallet.createMintQuote as Mock<any>).mockResolvedValueOnce({
        ...quote,
        amount: Amount.from(11),
      });

      const error = await handler.createQuote(buildCreateQuoteContext()).catch((caught) => caught);

      expect(error).toBeInstanceOf(MintQuoteValidationError);
      expect(error.message).toBe('Mint returned a BOLT11 quote for a different amount');
    });
  });

  describe('execute', () => {
    it('signs locked BOLT11 issuance with the persisted NUT-20 key', async () => {
      (wallet.mintProofs as Mock<any>).mockImplementation(async () => []);

      await handler.execute(buildExecuteContext({ ...executingOperation, pubkey: quotePubkey }));

      expect(keyRingService.getMintQuoteKeyPair).toHaveBeenCalledWith(quotePubkey);
      const call = (wallet.mintProofs as Mock<any>).mock.calls[0]?.slice(1);
      expect(call?.[0]).toEqual(Amount.from(10));
      expect(call?.[1]).toMatchObject({ quote: quoteId, pubkey: quotePubkey });
      expect(call?.[2]).toEqual({ privkey: bytesToHex(quoteSecretKey), keysetId: 'keyset-1' });
      const customOutputs = call?.[3] as
        | { type: string; data: Array<{ blindedMessage: { B_: string } }> }
        | undefined;
      expect(customOutputs?.type).toBe('custom');
      expect(customOutputs?.data.map(({ blindedMessage }) => blindedMessage.B_)).toEqual([
        'B_out_1',
        'B_out_2',
      ]);
    });

    it('rethrows mint operation errors unchanged', async () => {
      const originalError = new MintOperationError(20007, `Quote ${quoteId} expired`);
      (wallet.mintProofs as Mock<any>).mockRejectedValueOnce(originalError);

      const error = await handler
        .execute(buildExecuteContext({ ...executingOperation, pubkey: quotePubkey }))
        .catch((caught) => caught);

      expect(error).toBe(originalError);
      expect(error.code).toBe(20007);
      expect(error.message).toBe(`Quote ${quoteId} expired`);
    });

    it('reports a missing locked-quote signing key as a domain validation error', async () => {
      (keyRingService.getMintQuoteKeyPair as Mock<any>).mockResolvedValueOnce(null);

      const error = await handler
        .execute(buildExecuteContext({ ...executingOperation, pubkey: quotePubkey }))
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(MintQuoteKeyError);
      expect(error.message).toContain('Missing NUT-20 mint quote key');
      expect(wallet.mintProofs).not.toHaveBeenCalled();
    });

    it('preserves non-protocol locked issuance errors as the cause', async () => {
      const originalError = new Error('Transport disconnected');
      (wallet.mintProofs as Mock<any>).mockRejectedValueOnce(originalError);

      const error = await handler
        .execute(buildExecuteContext({ ...executingOperation, pubkey: quotePubkey }))
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('Locked BOLT11 mint failed: Transport disconnected');
      expect(error.cause).toBe(originalError);
    });
  });

  describe('recoverExecuting', () => {
    it.each(['observation', 'issuance', 'restoration'] as const)(
      'preserves Retry-After when %s is rate limited',
      async (stage) => {
        const error = new RateLimitError('rate limited', 120_000);
        const context = buildRecoverContext();
        if (stage === 'observation') {
          (mintAdapter.checkMintQuote as Mock<any>).mockRejectedValueOnce(error);
        } else if (stage === 'issuance') {
          (wallet.mintProofs as Mock<any>).mockRejectedValueOnce(error);
        } else {
          (wallet.mintProofs as Mock<any>).mockRejectedValueOnce(
            new MintOperationError(20002, 'Already issued'),
          );
          context.restoreOutputs = async () => {
            throw error;
          };
        }
        expect(await handler.recoverExecuting(context)).toMatchObject({
          status: 'UNRESOLVED',
          retryAfterMs: 120_000,
        });
      },
    );

    it('returns a terminal result when the mint rejects issuance with quote expired', async () => {
      const result = await handler.recoverExecuting(buildRecoverContext());

      expect(result).toEqual({
        status: 'REJECTED',
        error: `Recovered: quote ${quoteId} expired while executing mint`,
      });
      expect(wallet.mintProofs).toHaveBeenCalledTimes(1);
    });

    it('leaves other mint operation errors unresolved during recovery', async () => {
      (wallet.mintProofs as Mock<any>).mockRejectedValueOnce(
        new MintOperationError(20001, 'Unknown quote'),
      );

      const result = await handler.recoverExecuting(buildRecoverContext());

      expect(result).toEqual({
        status: 'UNRESOLVED',
        error: 'Unknown quote',
      });
      expect(wallet.mintProofs).toHaveBeenCalledTimes(1);
    });

    it('recovers locked issuance using accounting authority and the persisted key', async () => {
      (mintAdapter.checkMintQuote as Mock<any>).mockImplementation(async () => ({
        ...quote,
        state: 'UNPAID',
        pubkey: quotePubkey,
        amount_paid: Amount.from(10),
        amount_issued: Amount.zero(),
        updated_at: 10,
      }));
      (wallet.mintProofs as Mock<any>).mockImplementation(async () => []);

      const result = await handler.recoverExecuting({
        ...buildRecoverContext(),
        operation: { ...executingOperation, pubkey: quotePubkey },
      });

      expect(result).toMatchObject({ status: 'ISSUED', proofs: expect.any(Array) });
      const call = (wallet.mintProofs as Mock<any>).mock.calls[0]?.slice(1);
      expect(call?.[2]).toEqual({ privkey: bytesToHex(quoteSecretKey), keysetId: 'keyset-1' });
      const customOutputs = call?.[3] as
        | { type: 'custom'; data: Array<{ blindedMessage: { B_: string } }> }
        | undefined;
      expect(customOutputs?.data.map(({ blindedMessage }) => blindedMessage.B_)).toEqual([
        'B_out_1',
        'B_out_2',
      ]);
    });

    it.each([
      ['', undefined],
      [undefined, ''],
      ['', ''],
    ])('recovers unlocked ownership for remote %j and local %j', async (remote, local) => {
      const snapshot = { ...quote, pubkey: remote };
      (mintAdapter.checkMintQuote as Mock<any>).mockResolvedValueOnce(snapshot);
      (wallet.mintProofs as Mock<any>).mockResolvedValueOnce([]);
      const ctx = buildRecoverContext();
      ctx.operation = { ...ctx.operation, pubkey: local };

      const result = await handler.recoverExecuting(ctx);

      expect(result).toEqual({ status: 'ISSUED', proofs: [] });
      expect(ctx.recordQuoteSnapshot).toHaveBeenCalledWith(snapshot);
      expect(wallet.mintProofs).toHaveBeenCalledWith(
        'bolt11',
        ctx.operation.amount,
        expect.objectContaining({ quote: quoteId }),
        { keysetId },
        { type: 'custom', data: expect.any(Array) },
      );
      expect(keyRingService.getMintQuoteKeyPair).not.toHaveBeenCalled();
    });

    it.each(['', undefined, `02${'22'.repeat(32)}`])(
      'leaves remote ownership %j unresolved for a locked executing operation',
      async (pubkey) => {
        (mintAdapter.checkMintQuote as Mock<any>).mockImplementation(async () => ({
          ...quote,
          pubkey,
        }));

        const result = await handler.recoverExecuting({
          ...buildRecoverContext(),
          operation: { ...executingOperation, pubkey: quotePubkey },
        });

        expect(result).toEqual({
          status: 'UNRESOLVED',
          error: 'Recovered BOLT11 mint operation has mismatched NUT-20 quote ownership',
        });
        expect(wallet.mintProofs).not.toHaveBeenCalled();
        expect(restoreOutputs).not.toHaveBeenCalled();
      },
    );

    it('preserves quote context in recovery errors and logs', async () => {
      (mintAdapter.checkMintQuote as Mock<any>).mockRejectedValueOnce(
        new Error(`Quote ${quoteId} is temporarily unavailable`),
      );

      const result = await handler.recoverExecuting(buildRecoverContext());

      expect(result).toEqual({
        status: 'UNRESOLVED',
        error: `Quote ${quoteId} is temporarily unavailable`,
      });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect((logger.warn as Mock<any>).mock.calls[0]?.[1]).toEqual({
        mintUrl,
        quoteId,
        error: `Quote ${quoteId} is temporarily unavailable`,
      });
    });
  });

  describe('checkPending', () => {
    it.each([
      ['', undefined],
      [undefined, ''],
      ['', ''],
      [undefined, undefined],
      [quotePubkey, quotePubkey],
    ])('accepts matching ownership for remote %j and local %j', async (remote, local) => {
      const snapshot = { ...quote, pubkey: remote };
      (mintAdapter.checkMintQuote as Mock<any>).mockResolvedValueOnce(snapshot);
      const ctx = buildPendingContext();
      ctx.operation = { ...ctx.operation, pubkey: local };

      const result = await handler.checkPending(ctx);

      expect(result.validationFailure).toBeUndefined();
      expect(result.quoteSnapshot).toEqual(snapshot);
    });

    it.each(['', undefined, `03${'22'.repeat(32)}`])(
      'rejects remote ownership %j for a locked pending operation',
      async (pubkey) => {
        (mintAdapter.checkMintQuote as Mock<any>).mockResolvedValueOnce({ ...quote, pubkey });
        const ctx = buildPendingContext();
        ctx.operation = { ...ctx.operation, pubkey: quotePubkey };

        const result = await handler.checkPending(ctx);

        expect(result.quoteSnapshot).toBeUndefined();
        expect(result.validationFailure).toMatchObject({ code: 'invalid_quote', retryable: false });
      },
    );

    it.each([
      ['quote ID', { quote: 'other-quote' }],
      ['request', { request: 'lnbc1other' }],
      ['unit', { unit: 'usd' }],
      ['amount', { amount: Amount.from(11) }],
      ['NUT-20 pubkey', { pubkey: quotePubkey }],
    ] as Array<[string, Partial<MintQuoteBolt11Response>]>)(
      'reports a polled snapshot with a mismatched %s as a validation failure',
      async (_field, override) => {
        (mintAdapter.checkMintQuote as Mock<any>).mockResolvedValueOnce({
          ...quote,
          ...override,
        });

        const result = await handler.checkPending(buildPendingContext());

        expect(result.quoteSnapshot).toBeUndefined();
        expect(result.validationFailure).toMatchObject({
          code: 'invalid_quote',
          retryable: false,
        });
      },
    );

    it('reports the validated remote snapshot and observation time', async () => {
      (mintAdapter.checkMintQuote as Mock<any>).mockResolvedValueOnce({
        ...quote,
        state: 'UNPAID',
      });

      const result = await handler.checkPending(buildPendingContext());

      expect(result.quoteSnapshot).toEqual(expect.objectContaining({ state: 'UNPAID' }));
      expect(result.observedAt).toEqual(expect.any(Number));
      expect(logger.info).toHaveBeenCalledWith('Checking pending mint operation', {
        mintUrl,
        quoteId,
      });
    });
  });
  it.each(['quote', 'request'])(
    'rejects unrelated recovery %s before observation or issuance',
    async (field) => {
      const ctx = buildRecoverContext();
      (mintAdapter.checkMintQuote as Mock<any>).mockResolvedValueOnce({
        ...quote,
        [field]: 'unrelated',
      });
      const result = await handler.recoverExecuting(ctx);
      expect(result.status).toBe('UNRESOLVED');
      expect(ctx.recordQuoteSnapshot).not.toHaveBeenCalled();
      expect(wallet.mintProofs).not.toHaveBeenCalled();
    },
  );
});
