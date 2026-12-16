import type { Keypair, KeypairPurpose, KeyRingRepository } from '@cashu/coco-core/adapter';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { bytesToHex, hexToBytes, toNumber, toOptionalNumber } from './utils.ts';

const DEFAULT_KEYPAIR_PURPOSE: KeypairPurpose = 'p2pk';
const KEYPAIR_COLUMNS = 'public_key, secret_key, derivation_index, purpose';

interface KeypairRow {
  public_key: string;
  secret_key: string;
  derivation_index: PostgresInt | null;
  purpose: KeypairPurpose;
}

function rowToKeypair(row: KeypairRow, latest = false): Keypair {
  let secretKey: Uint8Array;
  try {
    secretKey = hexToBytes(row.secret_key);
  } catch (error) {
    throw new Error(
      `Failed to parse ${latest ? 'latest ' : ''}secret key for public key ${row.public_key}: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
      { cause: error },
    );
  }
  return {
    publicKeyHex: row.public_key,
    secretKey,
    derivationIndex: toOptionalNumber(row.derivation_index, 'derivation_index'),
    purpose: row.purpose ?? DEFAULT_KEYPAIR_PURPOSE,
  };
}

export class PostgresKeyRingRepository implements KeyRingRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async getPersistedKeyPair(publicKey: string, purpose?: KeypairPurpose): Promise<Keypair | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<KeypairRow>(
        `SELECT ${KEYPAIR_COLUMNS} FROM ${this.scope.qualify('coco_cashu_keypairs')}
         WHERE wallet_id = $1 AND public_key = $2 AND ($3::text IS NULL OR purpose = $3)`,
        [this.scope.walletId, publicKey, purpose ?? null],
      );
      return rows[0] ? rowToKeypair(rows[0]) : null;
    });
  }

  async setPersistedKeyPair(keyPair: Keypair): Promise<void> {
    const createdAt = Date.now();
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_keypairs')} AS stored
           (wallet_id, public_key, secret_key, created_at, derivation_index, purpose)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (wallet_id, public_key) DO UPDATE SET
           secret_key = excluded.secret_key,
           derivation_index = COALESCE(excluded.derivation_index, stored.derivation_index),
           purpose = excluded.purpose`,
        [
          this.scope.walletId,
          keyPair.publicKeyHex,
          bytesToHex(keyPair.secretKey),
          createdAt,
          keyPair.derivationIndex ?? null,
          keyPair.purpose ?? DEFAULT_KEYPAIR_PURPOSE,
        ],
      );
    });
  }

  async deletePersistedKeyPair(publicKey: string, purpose?: KeypairPurpose): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_keypairs')}
         WHERE wallet_id = $1 AND public_key = $2 AND ($3::text IS NULL OR purpose = $3)`,
        [this.scope.walletId, publicKey, purpose ?? null],
      );
    });
  }

  async getAllPersistedKeyPairs(purpose?: KeypairPurpose): Promise<Keypair[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<KeypairRow>(
        `SELECT ${KEYPAIR_COLUMNS} FROM ${this.scope.qualify('coco_cashu_keypairs')}
         WHERE wallet_id = $1 AND ($2::text IS NULL OR purpose = $2)`,
        [this.scope.walletId, purpose ?? null],
      );
      return rows.map((row) => rowToKeypair(row));
    });
  }

  async getLatestKeyPair(purpose?: KeypairPurpose): Promise<Keypair | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<KeypairRow>(
        `SELECT ${KEYPAIR_COLUMNS} FROM ${this.scope.qualify('coco_cashu_keypairs')}
         WHERE wallet_id = $1 AND ($2::text IS NULL OR purpose = $2)
         ORDER BY created_at DESC LIMIT 1`,
        [this.scope.walletId, purpose ?? null],
      );
      return rows[0] ? rowToKeypair(rows[0], true) : null;
    });
  }

  // Core compares both purpose-specific bounds and writes the key and allocation in one scope.
  async getLastAllocatedIndex(purpose: KeypairPurpose): Promise<number | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<{ last_allocated_index: PostgresInt }>(
        `SELECT last_allocated_index FROM ${this.scope.qualify('coco_cashu_keypair_derivation_allocations')}
         WHERE wallet_id = $1 AND purpose = $2`,
        [this.scope.walletId, purpose],
      );
      return rows[0] ? toNumber(rows[0].last_allocated_index, 'last_allocated_index') : null;
    });
  }

  async getHighestStoredDerivationIndex(purpose: KeypairPurpose): Promise<number | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<{ derivation_index: PostgresInt | null }>(
        `SELECT MAX(derivation_index) AS derivation_index FROM ${this.scope.qualify('coco_cashu_keypairs')}
         WHERE wallet_id = $1 AND purpose = $2`,
        [this.scope.walletId, purpose],
      );
      return toOptionalNumber(rows[0]?.derivation_index, 'derivation_index') ?? null;
    });
  }

  async setLastAllocatedIndex(purpose: KeypairPurpose, derivationIndex: number): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_keypair_derivation_allocations')}
           (wallet_id, purpose, last_allocated_index)
         VALUES ($1, $2, $3)
         ON CONFLICT (wallet_id, purpose) DO UPDATE SET last_allocated_index = excluded.last_allocated_index`,
        [this.scope.walletId, purpose, derivationIndex],
      );
    });
  }
}
