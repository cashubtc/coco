import type { Counter, CounterRepository } from '@cashu/coco-core/adapter';
import { normalizeMintUrl } from '@cashu/coco-core/adapter';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber } from './utils.ts';

export class PostgresCounterRepository implements CounterRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async getCounter(mintUrl: string, keysetId: string): Promise<Counter | null> {
    const url = normalizeMintUrl(mintUrl);
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<{ counter: PostgresInt }>(
        `SELECT counter FROM ${this.scope.qualify('coco_cashu_counters')}
         WHERE wallet_id = $1 AND mint_url = $2 AND keyset_id = $3`,
        [this.scope.walletId, url, keysetId],
      );
      const row = rows[0];
      return row ? { mintUrl: url, keysetId, counter: toNumber(row.counter, 'counter') } : null;
    });
  }

  async setCounter(mintUrl: string, keysetId: string, counter: number): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_counters')}
           (wallet_id, mint_url, keyset_id, counter)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (wallet_id, mint_url, keyset_id) DO UPDATE SET counter = excluded.counter`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), keysetId, counter],
      );
    });
  }
}
