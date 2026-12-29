import {
  isBlsKeyset,
  Mint,
  normalizeProofAmounts,
  type Wallet,
  type MintKeys,
  type MintKeyset,
  type KeyChainCache,
  type AuthProvider,
  type OutputDataCreator,
} from '@cashu/cashu-ts';
import { createStrictWallet } from '../infra/StrictWallet.ts';
import { publishOrDefer, type DeferPublication } from '../events/DeferredPublication.ts';
import type { MintMetadata } from '../mints/MintMetadata.ts';
import type { MintService } from './MintService';
import type { Logger } from '../logging/Logger.ts';
import type { SeedService } from './SeedService.ts';
import type { MintRequestProvider } from '../infra/MintRequestProvider.ts';
import { DEFAULT_UNIT, normalizeUnit } from '../amounts.ts';
import { KeysetSyncError, MintFetchError, ProofValidationError } from '../models/Error.ts';
import {
  normalizeKeysetUnit,
  selectActiveOutputKeyset,
  toCachedKeyset,
  type OutputKeysetPolicy,
} from '../proofs/KeysetSelection.ts';
import { fromMintKeyset } from '../proofs/KeysetValidation.ts';
import { normalizeMintUrl } from '../utils.ts';

type WalletSetup = { wallet: Wallet } | { error: unknown };

interface CachedWallet {
  wallet: Wallet;
  lastCheck: number;
}

export class WalletService {
  private walletCache: Map<string, CachedWallet> = new Map();
  private readonly CACHE_TTL = 5 * 60 * 1000;
  private cacheEpoch = 0;
  private readonly committedEpochs = new WeakMap<MintMetadata, number>();
  private readonly mintService: MintService;
  private readonly seedService: SeedService;
  private inFlight: Map<string, Promise<WalletSetup>> = new Map();
  private readonly logger?: Logger;
  private readonly requestProvider: MintRequestProvider;
  private readonly authProviderGetter?: (mintUrl: string) => AuthProvider | undefined;
  private readonly outputDataCreator?: OutputDataCreator;

  constructor(
    mintService: MintService,
    seedService: SeedService,
    requestProvider: MintRequestProvider,
    logger?: Logger,
    authProviderGetter?: (mintUrl: string) => AuthProvider | undefined,
    outputDataCreator?: OutputDataCreator,
  ) {
    this.mintService = mintService;
    this.seedService = seedService;
    this.requestProvider = requestProvider;
    this.logger = logger;
    this.authProviderGetter = authProviderGetter;
    this.outputDataCreator = outputDataCreator;
    // Stay coherent with MintService whenever stored metadata commits or is marked stale,
    // before mint:metadata-refreshed / mint:updated listeners run.
    this.mintService.onMetadataChanged?.((mintUrl, committed) => {
      this.clearCache(mintUrl);
      if (committed) this.committedEpochs.set(committed, this.cacheEpoch);
    });
  }

  async getWallet(mintUrl: string, unit: string, defer?: DeferPublication): Promise<Wallet> {
    const setup = await this.tryGetWallet(mintUrl, unit, defer);
    if ('error' in setup) throw setup.error;
    return setup.wallet;
  }

  /** Return remote and local setup failures separately from repository failures, which throw. */
  async tryGetWallet(
    mintUrl: string,
    unit: string,
    defer?: DeferPublication,
  ): Promise<WalletSetup> {
    if (!mintUrl || mintUrl.trim().length === 0) {
      throw new Error('mintUrl is required');
    }

    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    const normalizedUnit = normalizeUnit(unit);
    const cacheKey = this.getWalletCacheKey(normalizedMintUrl, normalizedUnit);

    // Serve from cache when fresh
    const cached = this.walletCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.lastCheck < this.CACHE_TTL) {
      this.logger?.debug('Wallet served from cache', {
        mintUrl: normalizedMintUrl,
        unit: normalizedUnit,
      });
      return { wallet: cached.wallet };
    }

    // De-duplicate concurrent requests per mintUrl
    const existing = this.inFlight.get(cacheKey);
    if (existing) return existing;

    // A listener requesting this Wallet Instance must see the completed build.
    // The initiating caller owns publication and can defer it until its locks are released.
    const publications: Array<() => void> = [];
    const promise = this.buildWallet(normalizedMintUrl, normalizedUnit, (publish) =>
      publications.push(publish),
    ).finally(() => {
      if (this.inFlight.get(cacheKey) === promise) this.inFlight.delete(cacheKey);
    });
    this.inFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      for (const publish of publications) publishOrDefer(publish, defer);
    }
  }

  async getWalletWithActiveKeysetId(
    mintUrl: string,
    unit: string,
    defer?: DeferPublication,
    policy: OutputKeysetPolicy = { allowV3: true },
  ): Promise<{
    wallet: Wallet;
    keysetId: string;
    keyset: MintKeyset;
    keys: MintKeys;
    unit: string;
  }> {
    const normalizedUnit = normalizeUnit(unit);
    const wallet = await this.getWallet(mintUrl, normalizedUnit, defer);
    // Choose from the exact Wallet Instance snapshot, even if a refresh raced this read.
    const url = normalizeMintUrl(mintUrl);
    const keysets = wallet.keyChain
      .getKeysets()
      .map((keyset) => fromMintKeyset(url, keyset.toMintKeyset(), keyset.keys));
    const keys = selectActiveOutputKeyset(url, normalizedUnit, keysets, policy);

    return {
      wallet,
      keysetId: keys.id,
      keyset: wallet.keyChain.getKeyset(keys.id).toMintKeyset(),
      keys,
      unit: normalizedUnit,
    };
  }

  /**
   * Clear cached wallet for a specific mint URL
   */
  clearCache(mintUrl: string, unit?: string): void {
    this.cacheEpoch++;
    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    if (unit !== undefined) {
      const normalizedUnit = normalizeUnit(unit, { defaultUnit: DEFAULT_UNIT });
      const cacheKey = this.getWalletCacheKey(normalizedMintUrl, normalizedUnit);
      this.walletCache.delete(cacheKey);
      this.inFlight.delete(cacheKey);
      this.logger?.debug('Wallet cache cleared', {
        mintUrl: normalizedMintUrl,
        unit: normalizedUnit,
      });
      return;
    }

    const prefix = `${normalizedMintUrl}::`;
    for (const key of this.walletCache.keys()) {
      if (key.startsWith(prefix)) {
        this.walletCache.delete(key);
      }
    }
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(prefix)) {
        this.inFlight.delete(key);
      }
    }
    this.logger?.debug('Wallet cache cleared', { mintUrl: normalizedMintUrl });
  }

  /**
   * Clear all cached wallets
   */
  clearAllCaches(): void {
    this.cacheEpoch++;
    this.walletCache.clear();
    this.inFlight.clear();
    this.logger?.debug('All wallet caches cleared');
  }

  /**
   * Force refresh mint data and get fresh wallet
   */
  async refreshWallet(mintUrl: string, unit: string): Promise<Wallet> {
    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    const normalizedUnit = normalizeUnit(unit);
    this.clearCache(normalizedMintUrl, normalizedUnit);
    await this.mintService.updateMintData(normalizedMintUrl);
    return this.getWallet(normalizedMintUrl, normalizedUnit);
  }

  private getWalletCacheKey(mintUrl: string, unit: string): string {
    return `${normalizeMintUrl(mintUrl)}::${normalizeUnit(unit, { defaultUnit: DEFAULT_UNIT })}`;
  }

  private async buildWallet(
    mintUrl: string,
    unit: string,
    defer?: DeferPublication,
  ): Promise<WalletSetup> {
    // An older read can finish after a refresh. Only the exact snapshot committed by this
    // build may adopt the new cache epoch when that commit invalidates the previous wallet.
    const startedAt = this.cacheEpoch;
    let metadata: MintMetadata;
    try {
      metadata = await this.mintService.ensureUpdatedMint(mintUrl, defer);
    } catch (error) {
      if (error instanceof MintFetchError || error instanceof KeysetSyncError) return { error };
      throw error;
    }
    const epoch = this.committedEpochs.get(metadata) ?? startedAt;
    try {
      return { wallet: await this.buildFromMetadata(mintUrl, unit, metadata, epoch) };
    } catch (error) {
      return { error };
    }
  }

  private async buildFromMetadata(
    normalizedMintUrl: string,
    normalizedUnit: string,
    metadata: MintMetadata,
    epoch: number,
  ): Promise<Wallet> {
    const { mint, keysets } = metadata;

    const validKeysets = keysets.filter(
      (keyset) =>
        !isBlsKeyset(keyset.id) &&
        keyset.keypairs &&
        Object.keys(keyset.keypairs).length > 0 &&
        normalizeKeysetUnit(keyset.unit) === normalizedUnit,
    );

    if (validKeysets.length === 0) {
      throw new ProofValidationError(
        `No valid keysets found for mint ${normalizedMintUrl} and unit ${normalizedUnit}`,
      );
    }

    const keysetCache = validKeysets.map(toCachedKeyset);

    const cache: KeyChainCache = {
      mintUrl: mint.mintUrl,
      keysets: keysetCache,
    };

    const seed = await this.seedService.getSeed();

    const requestFn = this.requestProvider.getRequestFn(normalizedMintUrl);
    const authProvider = this.authProviderGetter?.(normalizedMintUrl);
    const wallet = createStrictWallet(
      new Mint(normalizedMintUrl, { customRequest: requestFn, authProvider }),
      {
        unit: normalizedUnit,
        // @ts-ignore
        logger:
          this.logger && this.logger.child ? this.logger.child({ module: 'Wallet' }) : undefined,
        bip39seed: seed,
        outputDataCreator: this.outputDataCreator,
        // Callers hand this wallet inputs they already committed to. Spend exactly those, in order.
        selectProofs: (proofs) => ({ keep: [], send: normalizeProofAmounts(proofs) }),
      },
    );
    wallet.loadMintFromCache(mint.mintInfo, cache);

    if (this.cacheEpoch === epoch) {
      this.walletCache.set(this.getWalletCacheKey(normalizedMintUrl, normalizedUnit), {
        wallet,
        lastCheck: Date.now(),
      });
    }

    this.logger?.info('Wallet built', {
      mintUrl: normalizedMintUrl,
      unit: normalizedUnit,
      keysetCount: validKeysets.length,
    });
    return wallet;
  }
}
