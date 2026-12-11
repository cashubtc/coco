import { StaleKeysetError, Wallet, type Mint } from '@cashu/cashu-ts';
import { MintOperationError } from '../models/Error.ts';

type StrictWalletOptions = Omit<
  NonNullable<ConstructorParameters<typeof Wallet>[1]>,
  'strictCachedKeysets'
>;

/** Whether a mint rejected a request for its keyset: NUT-00 reserves 12000 to 12999 for this. */
export function isKeysetRejection(error: unknown): error is MintOperationError {
  return (
    error instanceof MintOperationError &&
    Number.isFinite(error.code) &&
    error.code >= 12000 &&
    error.code < 13000
  );
}

function unwrapStaleKeysetError(error: unknown): never {
  throw error instanceof StaleKeysetError && error.cause !== undefined ? error.cause : error;
}

/**
 * Builds a `cashu-ts` `Wallet` governed by Coco's keyset snapshot and error contract:
 * - `strictCachedKeysets: true` prevents `cashu-ts` from fetching mint keysets inside an
 *   operation, so keysets Coco gates out (such as v3 `02`-prefix keysets) can never re-enter.
 * - `StaleKeysetError` (which `cashu-ts` wraps around NUT-00 12000–12999 rejections) is
 *   unwrapped back to its underlying mint error at this boundary so every operation handler and
 *   caller classifies rejections by the mint's own `MintOperationError`.
 */
export function createStrictWallet(mint: Mint, options?: StrictWalletOptions): Wallet {
  const wallet = new Wallet(mint, {
    ...options,
    strictCachedKeysets: true,
  });
  return new Proxy(wallet, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        const result = Reflect.apply(value, target, args);
        if (result instanceof Promise) {
          return result.catch(unwrapStaleKeysetError);
        }
        return result;
      };
    },
  });
}
