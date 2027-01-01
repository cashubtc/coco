import type { Proof, TokenResponse } from '@cashu/cashu-ts';
import type { CoreEvents, EventBus } from '@core/events';
import type { Logger } from '@core/logging';
import { AuthSessionError, AuthSessionExpiredError } from '@core/models';
import type { AuthSessionRepository } from '@core/repositories';
import type { CoreTransactionRunner } from '@core/transactions/CoreTransaction';
import { normalizeMintUrl } from '@core/utils';
import type { AuthSession } from '../models/AuthSession';

export class AuthSessionService {
  constructor(
    private readonly repo: Pick<AuthSessionRepository, 'getSession'>,
    private readonly transactions: CoreTransactionRunner,
    private readonly eventBus: EventBus<CoreEvents>,
    private readonly logger?: Logger,
  ) {}

  /** Get a valid (non-expired) session; throws if missing or expired. */
  async getValidSession(mintUrl: string): Promise<AuthSession> {
    mintUrl = normalizeMintUrl(mintUrl);
    const session = await this.repo.getSession(mintUrl);
    if (!session) {
      throw new AuthSessionError(mintUrl, 'No auth session found');
    }
    const now = Math.floor(Date.now() / 1000);
    if (session.expiresAt <= now) {
      this.eventBus.emit('auth-session:expired', { mintUrl });
      throw new AuthSessionExpiredError(mintUrl);
    }
    return session;
  }

  /** Save OIDC tokens as a session. */
  async saveSession(
    mintUrl: string,
    tokens: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string },
    batPool?: Proof[],
  ): Promise<AuthSession> {
    mintUrl = normalizeMintUrl(mintUrl);
    const now = Math.floor(Date.now() / 1000);
    const session: AuthSession = {
      mintUrl,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: now + (tokens.expires_in ?? 3600),
      scope: tokens.scope,
      batPool,
    };
    await this.transactions.run((tx) => tx.authSessions.saveSession(session));
    this.eventBus.emit('auth-session:updated', { mintUrl });
    this.logger?.info('Auth session saved', { mintUrl, expiresAt: session.expiresAt });
    return session;
  }

  /** Refresh credentials without restoring a pool snapshot captured before a BAT was spent. */
  async refreshSession(
    mintUrl: string,
    previousToken: string,
    tokens: TokenResponse,
  ): Promise<AuthSession> {
    mintUrl = normalizeMintUrl(mintUrl);
    const accessToken = tokens.access_token;
    if (!accessToken) throw new AuthSessionError(mintUrl, 'Missing refreshed access token');
    const expiresAt = Math.floor(Date.now() / 1000) + (tokens.expires_in ?? 3600);
    return this.transactions.run(async (tx) => {
      const session = await tx.authSessions.getSession(mintUrl);
      if (session?.accessToken !== previousToken)
        throw new AuthSessionError(mintUrl, 'Auth session changed during refresh');
      const refreshed = {
        ...session,
        accessToken,
        refreshToken: tokens.refresh_token || session.refreshToken,
        expiresAt,
      };
      await tx.authSessions.saveSession(refreshed);
      return refreshed;
    });
  }

  /** Only the first consumer of an ordered pool snapshot may release its BAT to the caller. */
  async updateBatPool(previous: AuthSession, batPool: Proof[]): Promise<void> {
    const mintUrl = normalizeMintUrl(previous.mintUrl);
    const before = previous.batPool ?? [];
    await this.transactions.run(async (tx) => {
      const current = await tx.authSessions.getSession(mintUrl);
      if (
        !current ||
        current.accessToken !== previous.accessToken ||
        (current.batPool?.length ?? 0) !== before.length ||
        before.some((proof, i) => proof.secret !== current.batPool?.[i]?.secret)
      ) {
        throw new AuthSessionError(
          mintUrl,
          'Auth session or blind auth pool changed, retry the request',
        );
      }
      await tx.authSessions.saveSession({
        ...current,
        batPool: batPool.length ? batPool : undefined,
      });
    });
    this.logger?.debug('BAT pool updated', { mintUrl, poolSize: batPool.length });
  }

  /** Delete (logout) a session. */
  async deleteSession(mintUrl: string): Promise<void> {
    mintUrl = normalizeMintUrl(mintUrl);
    await this.transactions.run((tx) => tx.authSessions.deleteSession(mintUrl));
    this.eventBus.emit('auth-session:deleted', { mintUrl });
    this.logger?.info('Auth session deleted', { mintUrl });
  }

  /** Notify listeners that auth state changed (e.g. after restore) */
  emitUpdated(mintUrl: string): void {
    this.eventBus.emit('auth-session:updated', { mintUrl: normalizeMintUrl(mintUrl) });
  }

  /** Get session without expiry check; returns null if missing. */
  async getSession(mintUrl: string): Promise<AuthSession | null> {
    mintUrl = normalizeMintUrl(mintUrl);
    return this.repo.getSession(mintUrl);
  }

  /** Check whether a valid (non-expired) session exists for the given mint. */
  async hasSession(mintUrl: string): Promise<boolean> {
    try {
      await this.getValidSession(mintUrl);
      return true;
    } catch {
      return false;
    }
  }
}
