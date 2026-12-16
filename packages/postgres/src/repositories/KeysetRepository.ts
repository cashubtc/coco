import type { Keyset, KeysetRepository } from '@cashu/coco-core/adapter';
import {
  normalizeMintUrl,
  reconcileKeysetKeypairs,
  RepositoryTransactionConflictError,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { getUnixTimeSeconds, toNumber, toOptionalNumber } from './utils.ts';

interface KeysetRow {
  mint_url: string;
  id: string;
  unit: string | null;
  keypairs: string;
  active: boolean;
  fee_ppk: PostgresInt;
  final_expiry: PostgresInt | null;
  updated_at: PostgresInt;
}

const KEYSET_COLUMNS = 'mint_url, id, unit, keypairs, active, fee_ppk, final_expiry, updated_at';

function rowToKeyset(row: KeysetRow): Keyset {
  return {
    mintUrl: row.mint_url,
    id: row.id,
    unit: row.unit ?? '',
    keypairs: JSON.parse(row.keypairs),
    active: row.active,
    feePpk: toNumber(row.fee_ppk, 'fee_ppk'),
    finalExpiry: toOptionalNumber(row.final_expiry, 'final_expiry'),
    updatedAt: toNumber(row.updated_at, 'updated_at'),
  };
}

export class PostgresKeysetRepository implements KeysetRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async getKeysetsByMintUrl(mintUrl: string): Promise<Keyset[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<KeysetRow>(
        `SELECT ${KEYSET_COLUMNS} FROM ${this.scope.qualify('coco_cashu_keysets')}
         WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
      return rows.map(rowToKeyset);
    });
  }

  async getKeysetById(mintUrl: string, id: string): Promise<Keyset | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<KeysetRow>(
        `SELECT ${KEYSET_COLUMNS} FROM ${this.scope.qualify('coco_cashu_keysets')}
         WHERE wallet_id = $1 AND mint_url = $2 AND id = $3`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), id],
      );
      return rows[0] ? rowToKeyset(rows[0]) : null;
    });
  }

  updateKeyset(keyset: Omit<Keyset, 'keypairs' | 'updatedAt'>): Promise<void> {
    return this.addKeyset({ ...keyset, keypairs: {} });
  }

  async addKeyset(keyset: Omit<Keyset, 'updatedAt'>): Promise<void> {
    const mintUrl = normalizeMintUrl(keyset.mintUrl);
    const table = this.scope.qualify('coco_cashu_keysets');
    const identity = [this.scope.walletId, mintUrl, keyset.id];
    const now = getUnixTimeSeconds();
    await this.scope.runWrite(async (tx) => {
      // The wallet lock serializes root writes. Guard the snapshot too, since writes on
      // the same bound transaction can interleave between reconciliation and the upsert.
      for (let attempt = 0; attempt < 8; attempt++) {
        const { rows } = await tx.query<{ keypairs: string }>(
          `SELECT keypairs FROM ${table} WHERE wallet_id = $1 AND mint_url = $2 AND id = $3`,
          identity,
        );
        const stored = rows[0]?.keypairs;
        const keypairs = reconcileKeysetKeypairs(
          mintUrl,
          keyset.id,
          stored ? JSON.parse(stored) : undefined,
          keyset.keypairs ?? {},
        );
        const { rowCount } = await tx.query(
          `INSERT INTO ${table} AS current_keyset (wallet_id, ${KEYSET_COLUMNS})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (wallet_id, mint_url, id) DO UPDATE SET
             unit = excluded.unit,
             keypairs = excluded.keypairs,
             active = excluded.active,
             fee_ppk = excluded.fee_ppk,
             final_expiry = excluded.final_expiry,
             updated_at = excluded.updated_at
           WHERE current_keyset.wallet_id = $1 AND current_keyset.keypairs = $10`,
          [
            ...identity,
            keyset.unit,
            stringifyJson(keypairs),
            keyset.active,
            keyset.feePpk,
            keyset.finalExpiry ?? null,
            now,
            stored ?? null,
          ],
        );
        if (rowCount === 1) return;
      }
      throw new RepositoryTransactionConflictError(
        `Keyset ${keyset.id} for mint ${mintUrl} changed concurrently`,
      );
    });
  }

  async deleteKeyset(mintUrl: string, keysetId: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_keysets')}
         WHERE wallet_id = $1 AND mint_url = $2 AND id = $3`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), keysetId],
      );
    });
  }
}
