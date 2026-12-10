import type { Logger } from '../logging/Logger.ts';
import type { MintOperationError } from '../models/Error.ts';
import { normalizeMintUrl } from '../utils.ts';
import { isKeysetRejection } from './StrictWallet.ts';
import { RequestRateLimiter, type MintRequestBody } from './RequestRateLimiter.ts';

/**
 * A function compatible with cashu-ts's `_customRequest` parameter.
 */
export type MintRequestFn = <T>(options: {
  endpoint: string;
  requestBody?: MintRequestBody;
  headers?: Record<string, string>;
  method?: string;
}) => Promise<T>;

export type KeysetRejectionHandler = (mintUrl: string, error: MintOperationError) => void;

export interface MintRequestProviderOptions {
  /** Default capacity for rate limiters (default: 20) */
  capacity?: number;
  /** Default refill rate per minute (default: 20) */
  refillPerMinute?: number;
  /** Path prefixes to bypass rate limiting */
  bypassPathPrefixes?: string[];
  /** Send every request immediately, overriding all other limits (default: false) */
  disabled?: boolean;
  /** Optional per-mint configuration override */
  configForMint?: (mintUrl: string) => Partial<{
    capacity: number;
    refillPerMinute: number;
    bypassPathPrefixes: string[];
  }>;
  /** Called synchronously when any mint request fails with a NUT-00 12000–12999 keyset error. */
  onKeysetRejection?: KeysetRejectionHandler;
  logger?: Logger;
}

/**
 * Manages per-mint request rate limiters.
 *
 * This class provides a centralized way to share rate limiters across
 * all components that need to make HTTP requests to mints (WalletService,
 * MintAdapter, etc.).
 */
export class MintRequestProvider {
  private readonly limiters = new Map<string, RequestRateLimiter>();
  private keysetRejectionHandler?: KeysetRejectionHandler;
  private readonly options: Required<
    Omit<MintRequestProviderOptions, 'configForMint' | 'logger' | 'disabled' | 'onKeysetRejection'>
  > & {
    configForMint?: MintRequestProviderOptions['configForMint'];
    disabled: boolean;
    logger?: Logger;
  };

  constructor(options?: MintRequestProviderOptions) {
    this.keysetRejectionHandler = options?.onKeysetRejection;
    this.options = {
      capacity: options?.capacity ?? 20,
      refillPerMinute: options?.refillPerMinute ?? 20,
      bypassPathPrefixes: options?.bypassPathPrefixes ?? [],
      configForMint: options?.configForMint,
      disabled: options?.disabled ?? false,
      logger: options?.logger,
    };
  }

  /**
   * Register a synchronous observer invoked whenever any mint request fails with a NUT-00
   * 12000–12999 keyset rejection. Must stay local and non-throwing.
   */
  setKeysetRejectionHandler(handler?: KeysetRejectionHandler): void {
    this.keysetRejectionHandler = handler;
  }

  /**
   * Get the request function for a specific mint.
   * Creates a new rate limiter if one doesn't exist for this mint.
   */
  getRequestFn(mintUrl: string): MintRequestFn {
    const normalizedMintUrl = normalizeMintUrl(mintUrl);
    const request = this.getOrCreateLimiter(mintUrl).request;
    return <T>(options: Parameters<MintRequestFn>[0]): Promise<T> =>
      request<T>(options).catch((error: unknown): never => {
        if (isKeysetRejection(error)) {
          this.keysetRejectionHandler?.(normalizedMintUrl, error);
        }
        throw error;
      });
  }

  /**
   * Get or create a rate limiter for a specific mint.
   */
  private getOrCreateLimiter(mintUrl: string): RequestRateLimiter {
    const existing = this.limiters.get(mintUrl);
    if (existing) return existing;

    const perMintConfig = this.options.configForMint?.(mintUrl) ?? {};
    const limiter = new RequestRateLimiter({
      capacity: perMintConfig.capacity ?? this.options.capacity,
      refillPerMinute: perMintConfig.refillPerMinute ?? this.options.refillPerMinute,
      // Every pathname starts with '/', so this bypasses throttling for all requests.
      bypassPathPrefixes: this.options.disabled
        ? ['/']
        : (perMintConfig.bypassPathPrefixes ?? this.options.bypassPathPrefixes),
      logger: this.options.logger?.child
        ? this.options.logger.child({ module: 'RequestRateLimiter', mintUrl })
        : this.options.logger,
    });

    this.limiters.set(mintUrl, limiter);
    return limiter;
  }

  /**
   * Clear the rate limiter for a specific mint.
   */
  clearMint(mintUrl: string): void {
    this.limiters.delete(mintUrl);
  }

  /**
   * Clear all rate limiters.
   */
  clearAll(): void {
    this.limiters.clear();
  }
}
