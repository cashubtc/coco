import type { AuthSession, AuthSessionRepository } from '@cashu/coco-core/adapter';
import { deserializeAmount, normalizeMintUrl, stringifyJson } from '@cashu/coco-core/adapter';
import type { PostgresScopedExecutor } from '../scope.ts';
import type { PostgresInt } from './utils.ts';
import { toNumber } from './utils.ts';

interface AuthSessionRow {
  mint_url: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: PostgresInt;
  scope: string | null;
  bat_pool_json: string | null;
}

const SESSION_COLUMNS = 'mint_url, access_token, refresh_token, expires_at, scope, bat_pool_json';

function rowToSession(row: AuthSessionRow): AuthSession {
  const proofs = row.bat_pool_json
    ? (JSON.parse(row.bat_pool_json) as AuthSession['batPool'])
    : undefined;
  return {
    mintUrl: row.mint_url,
    accessToken: row.access_token,
    refreshToken: row.refresh_token ?? undefined,
    expiresAt: toNumber(row.expires_at, 'expires_at'),
    scope: row.scope ?? undefined,
    batPool: proofs?.map((proof) => ({ ...proof, amount: deserializeAmount(proof.amount) })),
  };
}

export class PostgresAuthSessionRepository implements AuthSessionRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async getSession(mintUrl: string): Promise<AuthSession | null> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<AuthSessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM ${this.scope.qualify('coco_cashu_auth_sessions')}
         WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
      return rows[0] ? rowToSession(rows[0]) : null;
    });
  }

  async saveSession(session: AuthSession): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.scope.qualify('coco_cashu_auth_sessions')} (wallet_id, ${SESSION_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (wallet_id, mint_url) DO UPDATE SET
           access_token = excluded.access_token,
           refresh_token = excluded.refresh_token,
           expires_at = excluded.expires_at,
           scope = excluded.scope,
           bat_pool_json = excluded.bat_pool_json`,
        [
          this.scope.walletId,
          normalizeMintUrl(session.mintUrl),
          session.accessToken,
          session.refreshToken ?? null,
          session.expiresAt,
          session.scope ?? null,
          session.batPool ? stringifyJson(session.batPool) : null,
        ],
      );
    });
  }

  async deleteSession(mintUrl: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_auth_sessions')}
         WHERE wallet_id = $1 AND mint_url = $2`,
        [this.scope.walletId, normalizeMintUrl(mintUrl)],
      );
    });
  }

  async getAllSessions(): Promise<AuthSession[]> {
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<AuthSessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM ${this.scope.qualify('coco_cashu_auth_sessions')}
         WHERE wallet_id = $1`,
        [this.scope.walletId],
      );
      return rows.map(rowToSession);
    });
  }
}
