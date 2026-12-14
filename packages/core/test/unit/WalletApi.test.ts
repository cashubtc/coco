import { createReceiveEnvironment, receiveKeys } from '../fixtures/ReceiveEnvironment.ts';
import { Amount } from '@cashu/cashu-ts';
import { describe, it, beforeEach, expect, mock } from 'bun:test';
import { WalletApi } from '../../api/WalletApi';
import { MintService } from '../../services/MintService';
import { WalletService } from '../../services/WalletService';
import { WalletRestoreService } from '../../services/WalletRestoreService';
import { EventBus } from '../../events/EventBus';
import type { CoreEvents } from '../../events/types';
import type { SweepKeysetResult } from '../../models/Sweep.ts';
import { ProofValidationError, UnknownMintError } from '../../models/Error';
import { getEncodedToken, OutputData, PaymentRequest } from '@cashu/cashu-ts';
import type { Proof } from '@cashu/cashu-ts';
import type { ReceiveOperationService } from '../../operations/receive/ReceiveOperationService';
import { TokenService } from '../../services/TokenService';

describe('WalletApi - Trust Enforcement', () => {
  let walletApi: WalletApi;
  let mockMintService: any;
  let mockWalletService: any;
  let mockBalanceQueries: any;
  let mockWalletRestoreService: any;
  let eventBus: EventBus<CoreEvents>;
  let receiveOperationService: ReceiveOperationService;
  let tokenService: TokenService;

  const testMintUrl = 'https://mint.test';
  const keysetId = receiveKeys;
  const testProofs: Proof[] = [
    {
      id: keysetId,
      amount: Amount.from(8),
      secret: 'secret-1',
      C: '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
    } as Proof,
  ];

  const makeOutputData = (secrets: string[]): OutputData[] =>
    secrets.map(
      (secret) =>
        new OutputData(
          { amount: Amount.from(10), id: keysetId, B_: `B_${secret}` },
          BigInt(1),
          new TextEncoder().encode(secret),
        ),
    );

  const encodeLegacyTokenWithoutUnit = (token: { mint: string; proofs: Proof[] }): string => {
    const legacyToken = {
      token: [
        {
          mint: token.mint,
          proofs: token.proofs.map((proof) => ({
            ...proof,
            amount: proof.amount.toNumber(),
          })),
        },
      ],
    };
    return `cashuA${Buffer.from(JSON.stringify(legacyToken))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')}`;
  };

  let receiveEnv: Awaited<ReturnType<typeof createReceiveEnvironment>>;

  beforeEach(async () => {
    eventBus = new EventBus<CoreEvents>();

    mockMintService = {
      isTrustedMint: mock(async (mintUrl: string) => false),
      addMintByUrl: mock(async () => ({ mint: {}, keysets: [{ id: 'keyset-1' }] })),
      ensureUpdatedMint: mock(async () => ({
        mint: { url: testMintUrl },
        keysets: [
          {
            id: keysetId,
            unit: 'sat',
            active: true,
            keys: {
              1: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
              2: '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
              4: '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
              8: '03774ae7f858a9411e5ef4246b70c65aac5649980be5c17891bbec17895da008cb',
              10: '03e5e8d9b1e9e1e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0',
            },
          },
        ],
      })),
    };

    mockWalletService = {
      getWallet: mock(async () => ({
        receive: mock(async () => []),
        getFeesForProofs: mock(() => Amount.zero()),
      })),
      getWalletWithActiveKeysetId: mock(async () => ({
        wallet: {
          receive: mock(async () => []),
          getFeesForProofs: mock(() => Amount.zero()),
        },
      })),
    };

    mockBalanceQueries = {
      getBalancesByMint: mock(async () => ({
        [testMintUrl]: {
          spendable: Amount.from(10),
          reserved: Amount.from(5),
          total: Amount.from(15),
          unit: 'sat',
        },
      })),
      getBalancesByMintAndUnit: mock(async () => ({
        [testMintUrl]: {
          sat: {
            spendable: Amount.from(10),
            reserved: Amount.from(5),
            total: Amount.from(15),
            unit: 'sat',
          },
        },
      })),
      getBalanceTotal: mock(async () => ({
        spendable: Amount.from(10),
        reserved: Amount.from(5),
        total: Amount.from(15),
        unit: 'sat',
      })),
      getBalanceTotalByUnit: mock(async () => ({
        sat: {
          spendable: Amount.from(10),
          reserved: Amount.from(5),
          total: Amount.from(15),
          unit: 'sat',
        },
      })),
    };

    mockWalletRestoreService = {};

    tokenService = new TokenService(mockMintService);

    receiveEnv = await createReceiveEnvironment();
    receiveOperationService = receiveEnv.buildService({ mintQueries: mockMintService });

    walletApi = new WalletApi(
      mockMintService,
      mockWalletService,
      mockWalletRestoreService,
      receiveOperationService,
      tokenService,
      mockBalanceQueries,
    );
  });

  describe('balances', () => {
    it('exposes the structured balances api', async () => {
      await expect(walletApi.balances.byMint()).resolves.toEqual({
        [testMintUrl]: {
          spendable: Amount.from(10),
          reserved: Amount.from(5),
          total: Amount.from(15),
          unit: 'sat',
        },
      });
      await expect(walletApi.balances.total()).resolves.toEqual({
        spendable: Amount.from(10),
        reserved: Amount.from(5),
        total: Amount.from(15),
        unit: 'sat',
      });
    });
  });

  describe('receive', () => {
    it('rejects a token from an untrusted mint without contacting the mint', async () => {
      mockMintService.isTrustedMint.mockImplementation(async () => false);

      const receive = walletApi.receive({ mint: testMintUrl, proofs: testProofs });

      await expect(receive).rejects.toThrow(UnknownMintError);
      expect(receiveEnv.remote.receive).not.toHaveBeenCalled();
    });
  });

  describe('restore', () => {
    it('should add mint during restore (creating as trusted by default)', async () => {
      mockWalletService.getWallet.mockImplementation(async () => ({}));

      mockWalletRestoreService.restoreKeyset = mock(async () => {});

      await walletApi.restore(testMintUrl + '///');

      expect(mockMintService.addMintByUrl).toHaveBeenCalledWith(testMintUrl, { trusted: true });
    });

    it('restores every advertised keyset unit by default', async () => {
      const satWallet = { unit: 'sat-wallet' };
      const usdWallet = { unit: 'usd-wallet' };
      mockMintService.addMintByUrl.mockImplementation(async () => ({
        mint: {},
        keysets: [
          { id: 'sat-keyset', unit: 'sat' },
          { id: 'usd-keyset', unit: 'USD' },
        ],
      }));
      mockWalletService.getWallet.mockImplementation(async (_mintUrl: string, unit: string) =>
        unit === 'usd' ? usdWallet : satWallet,
      );
      mockWalletRestoreService.restoreKeyset = mock(async () => {});

      await walletApi.restore(testMintUrl);

      expect(mockWalletService.getWallet).toHaveBeenCalledWith(testMintUrl, 'sat');
      expect(mockWalletService.getWallet).toHaveBeenCalledWith(testMintUrl, 'usd');
      expect(mockWalletRestoreService.restoreKeyset).toHaveBeenCalledWith(
        testMintUrl,
        satWallet,
        'sat-keyset',
        'sat',
      );
      expect(mockWalletRestoreService.restoreKeyset).toHaveBeenCalledWith(
        testMintUrl,
        usdWallet,
        'usd-keyset',
        'usd',
      );
    });

    it('restores only requested units when a unit filter is provided', async () => {
      const usdWallet = { unit: 'usd-wallet' };
      mockMintService.addMintByUrl.mockImplementation(async () => ({
        mint: {},
        keysets: [
          { id: 'sat-keyset', unit: 'sat' },
          { id: 'usd-keyset', unit: 'USD' },
        ],
      }));
      mockWalletService.getWallet.mockResolvedValue(usdWallet);
      mockWalletRestoreService.restoreKeyset = mock(async () => {});

      await walletApi.restore(testMintUrl, { units: ['USD'] });

      expect(mockWalletService.getWallet).toHaveBeenCalledTimes(1);
      expect(mockWalletService.getWallet).toHaveBeenCalledWith(testMintUrl, 'usd');
      expect(mockWalletRestoreService.restoreKeyset).toHaveBeenCalledTimes(1);
      expect(mockWalletRestoreService.restoreKeyset).toHaveBeenCalledWith(
        testMintUrl,
        usdWallet,
        'usd-keyset',
        'usd',
      );
    });
  });

  describe('sweep', () => {
    it.each([
      ['a 16-byte seed', new Uint8Array(16).fill(1)],
      ['a 63-byte seed', new Uint8Array(63).fill(1)],
      ['a 65-byte seed', new Uint8Array(65).fill(1)],
      ['a seed that is not a Uint8Array', Array.from({ length: 64 }, () => 1)],
    ])('rejects %s before it touches any keyset', async (_name, seed) => {
      mockWalletRestoreService.sweepKeyset = mock(async () => {
        throw new Error('not reached');
      });
      const error = await walletApi
        .sweep(testMintUrl, seed as unknown as Uint8Array)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ProofValidationError);
      expect((error as Error).message).toBe('Sweep seed must be a 64-byte Uint8Array');
      expect(mockMintService.addMintByUrl).not.toHaveBeenCalled();
      expect(mockWalletRestoreService.sweepKeyset).not.toHaveBeenCalled();
    });

    it('sweeps only requested units when a unit filter is provided', async () => {
      const bip39seed = new Uint8Array(64).fill(1);
      mockMintService.addMintByUrl.mockImplementation(async () => ({
        mint: {},
        keysets: [
          { id: 'sat-keyset', unit: 'sat' },
          { id: 'usd-keyset', unit: 'USD' },
        ],
      }));
      mockWalletRestoreService.sweepKeyset = mock(async () => ({
        keysetId: 'usd-keyset',
        unit: 'usd',
        status: 'noop',
      }));

      await walletApi.sweep(testMintUrl, bip39seed, { units: ['USD'] });

      expect(mockWalletRestoreService.sweepKeyset).toHaveBeenCalledTimes(1);
      expect(mockWalletRestoreService.sweepKeyset).toHaveBeenCalledWith(
        testMintUrl,
        'usd-keyset',
        bip39seed,
        'usd',
      );
    });
  });

  describe('sweep reports', () => {
    it('keeps all keyset outcomes after failures and preserves units and operation references', async () => {
      mockMintService.addMintByUrl.mockResolvedValue({
        keysets: [
          { id: 'first', unit: 'sat' },
          { id: 'bad', unit: 'sat' },
          { id: 'pending', unit: 'usd' },
          { id: 'uncertain', unit: 'sat' },
          { id: 'last', unit: 'usd' },
        ],
      });
      const cause = new Error('discovery unavailable');
      const outcomes: SweepKeysetResult[] = [
        {
          keysetId: 'first',
          unit: 'sat',
          status: 'transferred',
          receiveOperationId: 'receive-1',
          received: Amount.from(9),
          fee: Amount.from(1),
        },
        { keysetId: 'bad', unit: 'sat', status: 'failed', error: cause },
        {
          keysetId: 'pending',
          unit: 'usd',
          status: 'skipped',
          reason: 'pending',
          pending: { count: 1, amount: Amount.from(8) },
        },
        {
          keysetId: 'uncertain',
          unit: 'sat',
          status: 'unresolved',
          receiveOperationId: 'receive-2',
          error: new Error('connection lost'),
        },
        {
          keysetId: 'last',
          unit: 'usd',
          status: 'transferred',
          receiveOperationId: 'receive-3',
          received: Amount.from(19),
          fee: Amount.from(1),
        },
      ];
      mockWalletRestoreService.sweepKeyset = mock(async (_mint: string, id: string) => {
        if (id === 'bad') throw cause;
        return outcomes.find((outcome) => outcome.keysetId === id);
      });
      const report = await walletApi.sweep(`${testMintUrl}/`, new Uint8Array(64));
      expect(report).toEqual({ mintUrl: testMintUrl, keysets: outcomes });
    });

    it('returns an empty report when no units match', async () => {
      const result = await walletApi.sweep(testMintUrl, new Uint8Array(64), { units: [] });
      expect(result).toEqual({ mintUrl: testMintUrl, keysets: [] });
    });

    it.each(['failed', 'unresolved'] as const)(
      'returns the full report when every keyset is %s',
      async (status) => {
        const keysets = Array.from({ length: 5 }, (_, index) => ({
          id: `keyset-${index}`,
          unit: 'sat',
        }));
        mockMintService.addMintByUrl.mockResolvedValue({ keysets });
        const outcomes: SweepKeysetResult[] = keysets.map(({ id, unit }) => ({
          keysetId: id,
          unit,
          error: new Error('mint unavailable'),
          ...(status === 'unresolved'
            ? { status, receiveOperationId: `receive-${id}` }
            : { status }),
        }));
        mockWalletRestoreService.sweepKeyset = mock(async (_mint: string, id: string) =>
          outcomes.find((outcome) => outcome.keysetId === id),
        );
        const report = await walletApi.sweep(testMintUrl, new Uint8Array(64));
        expect(report).toEqual({ mintUrl: testMintUrl, keysets: outcomes });
      },
    );

    it('rejects mint setup failures before processing keysets', async () => {
      const error = new Error('mint setup failed');
      mockMintService.addMintByUrl.mockRejectedValue(error);
      mockWalletRestoreService.sweepKeyset = mock();
      await expect(walletApi.sweep(testMintUrl, new Uint8Array(64))).rejects.toBe(error);
      expect(mockWalletRestoreService.sweepKeyset).not.toHaveBeenCalled();
    });

    it('rejects invalid unit filters before processing keysets', async () => {
      mockWalletRestoreService.sweepKeyset = mock();
      await expect(
        walletApi.sweep(testMintUrl, new Uint8Array(64), { units: [' '] }),
      ).rejects.toThrow('Unit cannot be empty');
      expect(mockWalletRestoreService.sweepKeyset).not.toHaveBeenCalled();
    });
  });

  describe('decodeToken', () => {
    it('normalizes the embedded mint independently of the keyset lookup override', async () => {
      const encoded = encodeLegacyTokenWithoutUnit({
        mint: 'https://MINT.test:443///',
        proofs: testProofs,
      });
      const decoded = await walletApi.decodeToken(encoded, 'https://other.test:3338//');
      expect(mockMintService.ensureUpdatedMint).toHaveBeenCalledWith('https://other.test:3338');
      expect(decoded.mint).toBe(testMintUrl);
    });

    it('should use the wallet for the token mint', async () => {
      const token = {
        mint: testMintUrl,
        proofs: testProofs,
      };
      const encodedToken = getEncodedToken(token);
      const decodedToken = {
        mint: testMintUrl,
        proofs: testProofs,
      };

      const result = await walletApi.decodeToken(encodedToken);

      expect(mockMintService.ensureUpdatedMint).toHaveBeenCalledWith(testMintUrl);
      expect(result).toEqual({ ...decodedToken, unit: 'sat' });
    });

    it('infers a unitless token unit from proof keysets when no mint URL is provided', async () => {
      const token = {
        mint: testMintUrl,
        proofs: testProofs,
      };
      const encodedToken = encodeLegacyTokenWithoutUnit(token);
      mockMintService.ensureUpdatedMint.mockImplementation(async () => ({
        mint: { url: testMintUrl },
        keysets: [{ id: keysetId, unit: 'USD', active: true }],
      }));

      const result = await walletApi.decodeToken(encodedToken);

      expect(result.unit).toBe('usd');
    });
  });

  describe('encodeToken', () => {
    it('encodes the canonical mint without changing the caller’s token', () => {
      const token = { mint: testMintUrl + '///', proofs: testProofs };
      expect(walletApi.encodeToken(token)).toBe(getEncodedToken({ ...token, mint: testMintUrl }));
      expect(token.mint).toBe(testMintUrl + '///');
    });

    it('should encode tokens with default encoding', () => {
      const token = {
        mint: testMintUrl,
        proofs: testProofs,
      };

      const encodedToken = walletApi.encodeToken(token);

      expect(encodedToken).toBe(getEncodedToken(token));
    });
  });

  describe('encodePaymentRequest', () => {
    it.each(['creqA', 'creqB'] as const)(
      'canonicalizes %s mint lists without mutating the request',
      (version) => {
        const request = new PaymentRequest({ id: 'test-id', mints: [testMintUrl + '///'] });
        const encoded = walletApi.encodePaymentRequest(request, version);
        expect(PaymentRequest.fromEncodedRequest(encoded).mints).toEqual([testMintUrl]);
        expect(request.mints).toEqual([testMintUrl + '///']);
      },
    );

    it('should encode payment request as creqA by default', () => {
      const pr = new PaymentRequest({
        transport: [],
        id: 'test-id',
        amount: 10,
        unit: 'sat',
        mints: [testMintUrl],
      });

      const encoded = walletApi.encodePaymentRequest(pr);

      expect(encoded).toStartWith('creqA');
    });

    it('should encode payment request as creqA when specified', () => {
      const pr = new PaymentRequest({
        transport: [],
        id: 'test-id',
        amount: 10,
        unit: 'sat',
        mints: [testMintUrl],
      });

      const encoded = walletApi.encodePaymentRequest(pr, 'creqA');

      expect(encoded).toStartWith('creqA');
    });

    it('should encode payment request as creqB when specified', () => {
      const pr = new PaymentRequest({
        transport: [],
        id: 'test-id',
        amount: 10,
        unit: 'sat',
        mints: [testMintUrl],
      });

      const encoded = walletApi.encodePaymentRequest(pr, 'creqB');

      expect(encoded).toStartWith('CREQB');
    });
  });
});
