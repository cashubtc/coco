import { reconcileKeysetKeypairs } from '@cashu/coco-core/adapter';
import type { KeysetRepository, Keyset } from '@cashu/coco-core/adapter';
import type { IdbDb, KeysetRow } from '../lib/db.ts';

export class ScopedIdbKeysetRepository implements KeysetRepository {
  private readonly db: Pick<IdbDb, 'table'>;

  constructor(db: Pick<IdbDb, 'table'>) {
    this.db = db;
  }

  async getKeysetsByMintUrl(mintUrl: string): Promise<Keyset[]> {
    const rows = (await (this.db as any)
      .table('coco_cashu_keysets')
      .where('mintUrl')
      .equals(mintUrl)
      .toArray()) as KeysetRow[];
    return rows.map(
      (r) =>
        ({
          mintUrl: r.mintUrl,
          id: r.id,
          unit: r.unit ?? '',
          keypairs: JSON.parse(r.keypairs),
          active: !!r.active,
          ...(r.unlisted ? { unlisted: true as const } : {}),
          feePpk: r.feePpk,
          finalExpiry: r.finalExpiry,
          updatedAt: r.updatedAt,
        }) satisfies Keyset,
    );
  }

  async getKeysetById(mintUrl: string, id: string): Promise<Keyset | null> {
    const row = (await (this.db as any).table('coco_cashu_keysets').get([mintUrl, id])) as
      | KeysetRow
      | undefined;
    if (!row) return null;
    return {
      mintUrl: row.mintUrl,
      id: row.id,
      unit: row.unit ?? '',
      keypairs: JSON.parse(row.keypairs),
      active: !!row.active,
      ...(row.unlisted ? { unlisted: true as const } : {}),
      feePpk: row.feePpk,
      finalExpiry: row.finalExpiry,
      updatedAt: row.updatedAt,
    } satisfies Keyset;
  }

  updateKeyset(keyset: Omit<Keyset, 'keypairs' | 'updatedAt'>): Promise<void> {
    return this.addKeyset({ ...keyset, keypairs: {} });
  }

  async addKeyset(keyset: Omit<Keyset, 'updatedAt'>): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const existing = (await (this.db as any)
      .table('coco_cashu_keysets')
      .get([keyset.mintUrl, keyset.id])) as KeysetRow | undefined;
    const row: KeysetRow = {
      mintUrl: keyset.mintUrl,
      id: keyset.id,
      unit: keyset.unit,
      keypairs: JSON.stringify(
        reconcileKeysetKeypairs(
          keyset.mintUrl,
          keyset.id,
          existing?.keypairs ? JSON.parse(existing.keypairs) : undefined,
          keyset.keypairs ?? {},
        ),
      ),
      active: keyset.active ? 1 : 0,
      unlisted: keyset.unlisted,
      feePpk: keyset.feePpk,
      finalExpiry: keyset.finalExpiry,
      updatedAt: now,
    };
    await (this.db as any).table('coco_cashu_keysets').put(row);
  }

  async deleteKeyset(mintUrl: string, keysetId: string): Promise<void> {
    await (this.db as any).table('coco_cashu_keysets').delete([mintUrl, keysetId]);
  }
}

/** Root writes own a transaction; scoped repositories reuse their caller's transaction. */
export class IdbKeysetRepository extends ScopedIdbKeysetRepository {
  constructor(private readonly database: IdbDb) {
    super(database);
  }

  override addKeyset(keyset: Omit<Keyset, 'updatedAt'>): Promise<void> {
    return this.database.runTransaction('rw', ['coco_cashu_keysets'], (transaction) =>
      new ScopedIdbKeysetRepository(transaction).addKeyset(keyset),
    );
  }
}
