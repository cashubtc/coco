import type { MintQuoteRef } from '../models/QuoteIdentity.ts';
import { normalizeMintUrl } from '../utils.ts';

type LockQueue = {
  locked: boolean;
  waiters: Array<() => void>;
};

/**
 * In-memory FIFO lock keyed by mint URL.
 *
 * This lock coordinates proof selection/reservation critical sections across
 * operation services within a single runtime.
 */
export class MintScopedLock {
  private readonly queues = new Map<string, LockQueue>();

  async run<T>(key: string | undefined, work: () => Promise<T>): Promise<T> {
    if (key === undefined) return work();
    const release = await this.acquire(key);
    try {
      return await work();
    } finally {
      release();
    }
  }

  async acquire(mintUrl: string): Promise<() => void> {
    let queue = this.queues.get(mintUrl);
    if (!queue) {
      queue = { locked: false, waiters: [] };
      this.queues.set(mintUrl, queue);
    }

    if (queue.locked) {
      await new Promise<void>((resolve) => {
        queue!.waiters.push(resolve);
      });
    }

    queue.locked = true;

    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;

      const next = queue!.waiters.shift();
      if (next) {
        next();
        return;
      }

      queue!.locked = false;
      this.queues.delete(mintUrl);
    };
  }
}

/** Only reusable settlements must retire verification under the same lock as preparation. */
export function mintSettlementLockKey({
  mintUrl,
  method,
}: Pick<MintQuoteRef, 'mintUrl' | 'method'>) {
  return method === 'bolt11' ? undefined : normalizeMintUrl(mintUrl);
}

/**
 * The `MintScopedLock` key that serializes every standalone Mint Operation claim of one Mint Quote.
 * Batch Mint admission takes no Quote Identity lock; its serialized Wallet transaction chooses one
 * winner. Automatic claiming reuses the key only to identify one Quote Identity.
 */
export function mintQuoteLockKey(quote: MintQuoteRef): string {
  return `${normalizeMintUrl(quote.mintUrl)}::${quote.method}::${quote.quoteId}`;
}
