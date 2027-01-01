import {
  CTSError,
  HttpResponseError,
  Keyset as CashuKeyset,
  Mint,
  MintInfo as CashuMintInfo,
  NetworkError,
  isBlsKeyset,
  type CheckStatePayload,
  type OutputDataLike,
  type Proof,
  type MeltQuoteBolt11Response,
  type MeltQuoteBolt12Response,
  type MeltQuoteOnchainResponse,
  type MintQuoteBolt11Response,
  type MintQuoteBolt12Response,
  type MintQuoteOnchainResponse,
  type GetKeysetsResponse,
  type MintKeyset,
  type AuthProvider,
} from '@cashu/cashu-ts';
import type { Logger } from '../logging/Logger.ts';
import type { MintInfo } from '../types';
import type { MintRequestFn, MintRequestProvider } from './MintRequestProvider.ts';
import type { Keyset, KeysetKeypairs } from '../models/Keyset.ts';
import type { MintMetadataObservation } from '../mints/MintMetadata.ts';
import { KeysetSyncError, KeysetVerificationError, MintFetchError } from '../models/Error.ts';
import {
  fromMintKeyset,
  validateKeyset,
  validateKeysetMetadata,
} from '../proofs/KeysetValidation.ts';
import type { MintMethod } from '../operations/mint/MintMethodHandler.ts';

type NormalizedMintQuoteSnapshot<M extends MintMethod> = M extends 'bolt11'
  ? MintQuoteBolt11Response
  : M extends 'bolt12'
    ? MintQuoteBolt12Response
    : MintQuoteOnchainResponse;

/**
 * Adapter for making HTTP requests to Cashu mints.
 *
 * All requests are rate-limited through the MintRequestProvider,
 * sharing the same rate limits with other components (e.g., WalletService).
 */
export class MintAdapter {
  private cashuMints: Record<string, Mint> = {};
  private readonly requestProvider: MintRequestProvider;
  private readonly authProviders = new Map<string, AuthProvider>();
  private readonly logger?: Logger;

  constructor(requestProvider: MintRequestProvider, logger?: Logger) {
    this.requestProvider = requestProvider;
    this.logger = logger;
  }

  /** Register an AuthProvider for a mint (NUT-21/22). Invalidates the cached Mint instance. */
  setAuthProvider(mintUrl: string, provider: AuthProvider): void {
    this.authProviders.set(mintUrl, provider);
    delete this.cashuMints[mintUrl];
  }

  /** Get the AuthProvider for a mint (if registered). */
  getAuthProvider(mintUrl: string): AuthProvider | undefined {
    return this.authProviders.get(mintUrl);
  }

  /** Remove the AuthProvider for a mint. Invalidates the cached Mint instance. */
  clearAuthProvider(mintUrl: string): void {
    this.authProviders.delete(mintUrl);
    delete this.cashuMints[mintUrl];
  }

  async fetchMintInfo(mintUrl: string): Promise<MintInfo> {
    const cashuMint = this.getCashuMint(mintUrl);
    // getInfo() returns the wire response; normalize it so stored mint info reads as before.
    return CashuMintInfo.normalizeInfo(await cashuMint.getInfo());
  }

  async fetchKeysets(mintUrl: string): Promise<GetKeysetsResponse> {
    const cashuMint = this.getCashuMint(mintUrl);
    const request = this.requestProvider.getRequestFn(mintUrl);
    // RC.15 normalizes the entire list at once. Isolate a bad fee or expiry before that
    // step, keeping the ID for omission tracking and the original list size for SDK limits.
    const customRequest: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
      const response = await request<GetKeysetsResponse>(options);
      if (!Array.isArray(response?.keysets)) return response as T;
      const keysets = response.keysets.map((entry) => {
        try {
          CashuKeyset.fromMintApi(entry);
          return entry;
        } catch (error) {
          if (!(error instanceof CTSError)) throw error;
          return { id: entry.id };
        }
      });
      return { ...response, keysets } as T;
    };
    return cashuMint.getKeySets({ customRequest });
  }

  /**
   * Fetches the keys a mint publishes for one of its advertised keysets.
   *
   * Takes the `/v1/keysets` entry rather than a bare id because a keyset id commits to its keys
   * (NUT-02), v2 and v3 commit to unit and fee, and v2 also commits to expiry. Reconcile
   * the two responses, then verify every point and the advertised entry's commitments.
   */
  async fetchKeysForId(mintUrl: string, keyset: MintKeyset): Promise<KeysetKeypairs> {
    const advertised = fromMintKeyset(mintUrl, keyset, {});
    if (typeof keyset.active !== 'boolean' || !validateKeysetMetadata(advertised))
      throw new KeysetVerificationError(mintUrl, keyset.id, 'Invalid keyset metadata');
    const cashuMint = this.getCashuMint(mintUrl);
    const { keysets } = await cashuMint.getKeys(keyset.id).catch((error: unknown) => {
      // The SDK validates the response shape before returning it. Preserve transport failures.
      if (
        error instanceof CTSError &&
        !(error instanceof HttpResponseError) &&
        !(error instanceof NetworkError)
      )
        throw new KeysetVerificationError(mintUrl, keyset.id, 'Invalid keys response', error);
      throw error;
    });
    const [fetched] = keysets;
    if (keysets.length !== 1 || !fetched) {
      throw new KeysetVerificationError(
        mintUrl,
        keyset.id,
        `Expected 1 keyset for ${keyset.id}, got ${keysets.length}`,
      );
    }
    try {
      CashuKeyset.fromMintApi(keyset, fetched);
    } catch (error) {
      throw new KeysetVerificationError(
        mintUrl,
        keyset.id,
        `Mint served keys that contradict keyset ${keyset.id}`,
        error,
      );
    }
    if (!validateKeyset({ ...advertised, keypairs: fetched.keys })) {
      throw new KeysetVerificationError(
        mintUrl,
        keyset.id,
        `Keys returned for keyset ${keyset.id} are invalid or do not derive its id`,
      );
    }
    return fetched.keys;
  }

  /** Fetches a metadata observation, reusing known keys without accessing Wallet storage. */
  async fetchMintMetadata(
    mintUrl: string,
    knownKeysets: readonly Keyset[],
  ): Promise<MintMetadataObservation> {
    const observedAt = Math.floor(Date.now() / 1000);
    const mintInfo = await this.fetchMintInfo(mintUrl).catch((error: unknown) => {
      throw new MintFetchError(mintUrl, undefined, error);
    });
    const result = await this.fetchKeysets(mintUrl).catch((error: unknown) => {
      throw new MintFetchError(mintUrl, 'Failed to fetch keysets', error);
    });
    const advertised = result.keysets.filter(
      (keyset) => typeof keyset.id === 'string' && !isBlsKeyset(keyset.id),
    );
    const advertisedKeysetIds = advertised.map(({ id }) => id);
    const observed = await Promise.all(
      advertised.map(async (keyset) => {
        const known = knownKeysets.find((candidate) => candidate.id === keyset.id);
        // Validate retained points against the new advertisement before reusing them.
        const candidate = fromMintKeyset(mintUrl, keyset, known?.keypairs ?? {});
        if (typeof keyset.active === 'boolean' && validateKeyset(candidate)) return candidate;
        try {
          return { ...candidate, keypairs: await this.fetchKeysForId(mintUrl, keyset) };
        } catch (error) {
          // A bad advertisement must neither discard other keysets nor count as an omission.
          if (error instanceof KeysetVerificationError) {
            this.logger?.warn('Skipping keyset whose keys failed NUT-02 verification', {
              mintUrl,
              keysetId: keyset.id,
              error,
            });
            return null;
          }
          if (error instanceof KeysetSyncError) throw error;
          throw new KeysetSyncError(mintUrl, keyset.id, undefined, error);
        }
      }),
    );
    const keysets = observed.filter((keyset) => keyset !== null);
    return { mintUrl, mintInfo, advertisedKeysetIds, keysets, observedAt };
  }

  private getCashuMint(mintUrl: string): Mint {
    if (!this.cashuMints[mintUrl]) {
      const requestFn = this.requestProvider.getRequestFn(mintUrl);
      const authProvider = this.authProviders.get(mintUrl);
      this.cashuMints[mintUrl] = new Mint(mintUrl, { customRequest: requestFn, authProvider });
    }
    return this.cashuMints[mintUrl];
  }

  async checkMintQuote<M extends MintMethod>(
    mintUrl: string,
    method: M,
    quoteId: string,
  ): Promise<NormalizedMintQuoteSnapshot<M>> {
    const cashuMint = this.getCashuMint(mintUrl);
    if (this.getAuthProvider(mintUrl)) {
      // CDK omits /{quote_id} from its GET advertisement. Normalize just that route in
      // the SDK cache so cashu-ts signs the actual path and applies its redirect policy.
      const info = await cashuMint.fetchMintInfo();
      if (typeof info.version === 'string' && info.version.startsWith('cdk-mintd/')) {
        const cache = info.cache;
        const endpoints = cache.nuts['22']?.protected_endpoints;
        const route =
          Array.isArray(endpoints) &&
          endpoints.find(
            (entry) => entry?.method === 'GET' && entry.path === `/v1/mint/quote/${method}`,
          );
        if (route) {
          route.path += '/*';
          cashuMint.setMintInfo(cache);
        }
      }
    }
    return cashuMint.checkMintQuote<NormalizedMintQuoteSnapshot<M>>(method, quoteId);
  }

  /** Send one NUT-29 mint-quote batch check through the shared auth and rate-limit boundary. */
  async checkMintQuoteBatch<M extends MintMethod>(
    mintUrl: string,
    method: M,
    quoteIds: string[],
  ): Promise<NormalizedMintQuoteSnapshot<M>[]> {
    return this.getCashuMint(mintUrl).checkMintQuoteBatch<NormalizedMintQuoteSnapshot<M>>(
      method,
      quoteIds,
    );
  }

  // Check current state of a bolt11 melt quote (returns full response including change)
  async checkMeltQuote(mintUrl: string, quoteId: string): Promise<MeltQuoteBolt11Response> {
    const cashuMint = this.getCashuMint(mintUrl);
    return await cashuMint.checkMeltQuoteBolt11(quoteId);
  }

  // Check current state of a bolt12 melt quote (returns full response including change)
  async checkMeltQuoteBolt12(mintUrl: string, quoteId: string): Promise<MeltQuoteBolt12Response> {
    const cashuMint = this.getCashuMint(mintUrl);
    return await cashuMint.checkMeltQuoteBolt12(quoteId);
  }

  // Check current state of an onchain melt quote (returns full response including change/outpoint)
  async checkMeltQuoteOnchain(mintUrl: string, quoteId: string): Promise<MeltQuoteOnchainResponse> {
    const cashuMint = this.getCashuMint(mintUrl);
    return await cashuMint.checkMeltQuoteOnchain(quoteId);
  }

  // Check current state of a bolt11 melt quote (returns only state)
  async checkMeltQuoteState(
    mintUrl: string,
    quoteId: string,
  ): Promise<MeltQuoteBolt11Response['state']> {
    const res = await this.checkMeltQuote(mintUrl, quoteId);
    return res.state;
  }

  // Check current state of a bolt12 melt quote (returns only state)
  async checkMeltQuoteBolt12State(
    mintUrl: string,
    quoteId: string,
  ): Promise<MeltQuoteBolt12Response['state']> {
    const res = await this.checkMeltQuoteBolt12(mintUrl, quoteId);
    return res.state;
  }

  // Check current state of an onchain melt quote (returns only state)
  async checkMeltQuoteOnchainState(
    mintUrl: string,
    quoteId: string,
  ): Promise<MeltQuoteOnchainResponse['state']> {
    const res = await this.checkMeltQuoteOnchain(mintUrl, quoteId);
    return res.state;
  }

  // Batch check of proof states by Y values (up to 100 per request)
  async checkProofStates(mintUrl: string, Ys: string[]) {
    const cashuMint = this.getCashuMint(mintUrl);
    const payload: CheckStatePayload = { Ys };
    const response = await cashuMint.check(payload);
    return response.states;
  }

  async customMeltBolt11(
    mintUrl: string,
    proofsToSend: Proof[],
    changeOutputs: OutputDataLike[],
    quoteId: string,
  ): Promise<MeltQuoteBolt11Response> {
    const cashuMint = this.getCashuMint(mintUrl);
    return cashuMint.meltBolt11(meltPayload(quoteId, proofsToSend, changeOutputs));
  }

  async customMeltBolt12(
    mintUrl: string,
    proofsToSend: Proof[],
    changeOutputs: OutputDataLike[],
    quoteId: string,
  ): Promise<MeltQuoteBolt12Response> {
    const cashuMint = this.getCashuMint(mintUrl);
    return cashuMint.meltBolt12(meltPayload(quoteId, proofsToSend, changeOutputs));
  }

  async customMeltOnchain(
    mintUrl: string,
    proofsToSend: Proof[],
    changeOutputs: OutputDataLike[],
    quoteId: string,
    feeIndex: number,
  ): Promise<MeltQuoteOnchainResponse> {
    const cashuMint = this.getCashuMint(mintUrl);
    return cashuMint.meltOnchain({
      ...meltPayload(quoteId, proofsToSend, changeOutputs),
      fee_index: feeIndex,
      prefer_async: true,
    });
  }
}

/** Custom Melts bypass Wallet input preparation. Only send the protocol fields to the Mint. */
function meltPayload(quote: string, proofs: Proof[], change: OutputDataLike[]) {
  return {
    quote,
    inputs: proofs.map(({ id, amount, secret, C, witness }) => ({
      id,
      amount,
      secret,
      C,
      ...(witness !== undefined && { witness }),
    })),
    outputs: change.map(({ blindedMessage: { id, amount, B_ } }) => ({ id, amount, B_ })),
  };
}
