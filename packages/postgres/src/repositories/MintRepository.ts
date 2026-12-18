import type { Mint, MintRepository } from '@cashu/coco-core/adapter';
import { normalizeMintUrl, stringifyJson } from '@cashu/coco-core/adapter';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber } from './utils.ts';

interface MintRow {
  mint_url: string;
  name: string;
  mint_info: string;
  trusted: boolean;
  created_at: PostgresInt;
  updated_at: PostgresInt;
}

const MINT_COLUMNS = 'mint_url, name, mint_info, trusted, created_at, updated_at';

function rowToMint(row: MintRow): Mint {
  return {
    mintUrl: row.mint_url,
    name: row.name,
    mintInfo: JSON.parse(row.mint_info),
    trusted: row.trusted,
    createdAt: toNumber(row.created_at, 'created_at'),
    updatedAt: toNumber(row.updated_at, 'updated_at'),
  };
}

export class PostgresMintRepository implements MintRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async isTrustedMint(mintUrl: string): Promise<boolean> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<{ trusted: boolean }>(
        `SELECT trusted FROM ${this.scope.qualify('coco_cashu_mints')}
         WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
      return rows[0]?.trusted === true;
    });
  }

  async getMintByUrl(mintUrl: string): Promise<Mint> {
    const mint = await this.findMintByUrl(mintUrl);
    if (!mint) throw new Error(`Mint not found: ${mintUrl}`);
    return mint;
  }

  async findMintByUrl(mintUrl: string): Promise<Mint | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintRow>(
        `SELECT ${MINT_COLUMNS} FROM ${this.scope.qualify('coco_cashu_mints')}
         WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
      return rows[0] ? rowToMint(rows[0]) : null;
    });
  }

  getAllMints(): Promise<Mint[]> {
    return this.listMints(false);
  }

  getAllTrustedMints(): Promise<Mint[]> {
    return this.listMints(true);
  }

  private listMints(trustedOnly: boolean): Promise<Mint[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<MintRow>(
        `SELECT ${MINT_COLUMNS} FROM ${this.scope.qualify('coco_cashu_mints')}
         WHERE wallet_id = $1${trustedOnly ? ' AND trusted' : ''}`,
        [this.scope.walletId],
      );
      return rows.map(rowToMint);
    });
  }

  addNewMint(mint: Mint): Promise<void> {
    return this.upsertMint(mint, true);
  }

  addOrUpdateMint(mint: Mint): Promise<void> {
    return this.upsertMint(mint, false);
  }

  updateMint(mint: Mint): Promise<void> {
    return this.addNewMint(mint);
  }

  private upsertMint(mint: Mint, replaceCreatedAt: boolean): Promise<void> {
    return this.scope.runWrite(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_mints')} (wallet_id, ${MINT_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (wallet_id, mint_url) DO UPDATE SET
           name = excluded.name,
           mint_info = excluded.mint_info,
           trusted = excluded.trusted,
           ${replaceCreatedAt ? 'created_at = excluded.created_at,' : ''}
           updated_at = excluded.updated_at`,
        [
          this.scope.walletId,
          normalizeMintUrl(mint.mintUrl),
          mint.name,
          stringifyJson(mint.mintInfo),
          mint.trusted,
          mint.createdAt,
          mint.updatedAt,
        ],
      );
    });
  }

  async setMintTrusted(mintUrl: string, trusted: boolean): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `UPDATE ${this.scope.qualify('coco_cashu_mints')} SET trusted = $3
         WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), trusted],
      );
    });
  }

  async deleteMint(mintUrl: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_mints')}
         WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
    });
  }
}
