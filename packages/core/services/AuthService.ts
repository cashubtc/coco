import {
  AuthManager,
  type AuthProvider,
  Mint,
  OIDCAuth,
  type TokenResponse,
} from '@cashu/cashu-ts';
import type { MintAdapter } from '@core/infra/MintAdapter';
import type { Logger } from '@core/logging';
import { type AuthSession, AuthSessionError } from '@core/models';
import { MintScopedLock } from '@core/operations/MintScopedLock';
import { normalizeMintUrl } from '@core/utils';
import type { AuthSessionService } from './AuthSessionService';

interface ActiveSession {
  /** OIDC listeners remain attached here when the auth keyset rotates. */
  auth: AuthManager;
  /** Last committed credential, independent of an SDK refresh still being persisted. */
  accessToken: string;
  /** Only explicit setCAT calls invalidate pending use. SDK refreshes keep the same session. */
  catVersion: number;
  pool: AuthManager;
  provider: AuthProvider;
}

/** Coordinates NUT-21 credentials and single-use NUT-22 proofs with the durable auth session. */
export class AuthService {
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly lock = new MintScopedLock();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly polling = new Set<() => void>();
  private closed = false;

  constructor(
    private readonly authSessionService: AuthSessionService,
    private readonly mintAdapter: MintAdapter,
    private readonly logger?: Logger,
  ) {}

  /** Start OIDC Device Code authorization. A successful poll installs the session. */
  async startDeviceAuth(mintUrl: string) {
    mintUrl = normalizeMintUrl(mintUrl);
    this.assertOpen(mintUrl);
    const auth = new AuthManager(mintUrl);
    const oidc = await this.attachOIDC(mintUrl, auth);
    this.assertOpen(mintUrl);
    const device = await oidc.startDeviceAuth();

    return {
      verification_uri: device.verification_uri,
      verification_uri_complete: device.verification_uri_complete,
      user_code: device.user_code,
      poll: async (): Promise<TokenResponse> => {
        this.assertOpen(mintUrl);
        const cancel = () => device.cancel();
        this.polling.add(cancel);
        try {
          const tokens = await device.poll();
          await this.establish(mintUrl, auth, {
            access_token: tokens.access_token!,
            refresh_token: tokens.refresh_token,
            expires_in: tokens.expires_in,
          });
          return tokens;
        } finally {
          this.polling.delete(cancel);
        }
      },
      cancel: device.cancel,
    };
  }

  /** Install OIDC tokens obtained externally, e.g. via Authorization Code + PKCE. */
  async login(
    mintUrl: string,
    tokens: {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    },
  ): Promise<AuthSession> {
    mintUrl = normalizeMintUrl(mintUrl);
    this.assertOpen(mintUrl);
    const auth = new AuthManager(mintUrl);
    auth.setCAT(tokens.access_token);
    if (tokens.refresh_token) await this.attachOIDC(mintUrl, auth);
    return this.establish(mintUrl, auth, tokens);
  }

  private establish(
    mintUrl: string,
    auth: AuthManager,
    tokens: Parameters<AuthSessionService['saveSession']>[1],
  ): Promise<AuthSession> {
    return this.run(mintUrl, async () => {
      const session = await this.authSessionService.saveSession(mintUrl, tokens);
      this.install(session, auth);
      this.logger?.info('Auth session established', { mintUrl });
      return session;
    });
  }

  /** Reopen the persisted session, including signing material for unused v3 BATs. */
  async restore(mintUrl: string): Promise<boolean> {
    mintUrl = normalizeMintUrl(mintUrl);
    return this.run(mintUrl, async () => {
      let session = await this.authSessionService.getSession(mintUrl);
      if (!session) return false;
      const expired = session.expiresAt <= Math.floor(Date.now() / 1000);
      if (expired && !session.refreshToken) return false;

      const auth = new AuthManager(mintUrl);
      auth.setCAT(session.accessToken);
      if (session.refreshToken) {
        let tokens: TokenResponse | undefined;
        try {
          const oidc = await this.attachOIDC(mintUrl, auth);
          // rc.15 setCAT imports only the access token. Refresh an expired credential
          // explicitly so the SDK listener also receives the expiry and refresh token.
          if (expired) tokens = await oidc.refresh(session.refreshToken);
        } catch {
          this.logger?.warn('Failed to restore OIDC credentials', { mintUrl });
          if (expired) return false;
        }
        if (tokens) {
          session = await this.authSessionService.refreshSession(
            mintUrl,
            session.accessToken,
            tokens,
          );
        }
      }
      this.install(session, auth);
      this.authSessionService.emitUpdated(mintUrl);
      return true;
    });
  }

  /** Delete the auth session and disconnect the AuthProvider. */
  async logout(mintUrl: string): Promise<void> {
    mintUrl = normalizeMintUrl(mintUrl);
    await this.run(mintUrl, async () => {
      await this.authSessionService.deleteSession(mintUrl);
      this.sessions.delete(mintUrl);
      this.mintAdapter.clearAuthProvider(mintUrl);
    });
  }

  /** Drain admitted session changes before storage closes. Only logout deletes stored tokens. */
  async dispose(): Promise<void> {
    this.closed = true;
    for (const cancel of this.polling) cancel();
    // An admitted SDK call can enqueue its refresh write while we are draining it.
    while (this.pending.size) await Promise.allSettled(this.pending);
    for (const mintUrl of this.sessions.keys()) this.mintAdapter.clearAuthProvider(mintUrl);
    this.sessions.clear();
  }

  private async run<T>(mintUrl: string, work: () => Promise<T>): Promise<T> {
    this.assertOpen(mintUrl);
    return this.track(this.lock.run(mintUrl, work));
  }

  private async track<T>(pending: Promise<T>): Promise<T> {
    this.pending.add(pending);
    try {
      return await pending;
    } finally {
      this.pending.delete(pending);
    }
  }

  private assertOpen(mintUrl: string) {
    if (this.closed) throw new AuthSessionError(mintUrl, 'Coco Session is closed');
  }

  async getSession(mintUrl: string): Promise<AuthSession> {
    this.assertOpen(mintUrl);
    return this.authSessionService.getValidSession(mintUrl);
  }

  async hasSession(mintUrl: string): Promise<boolean> {
    this.assertOpen(mintUrl);
    return this.authSessionService.hasSession(mintUrl);
  }

  getAuthProvider(mintUrl: string): AuthProvider | undefined {
    return this.sessions.get(normalizeMintUrl(mintUrl))?.provider;
  }

  getPoolSize(mintUrl: string): number {
    return this.sessions.get(normalizeMintUrl(mintUrl))?.pool.poolSize ?? 0;
  }

  private async attachOIDC(mintUrl: string, auth: AuthManager): Promise<OIDCAuth> {
    const mint = new Mint(mintUrl, { authProvider: auth });
    const oidc = OIDCAuth.fromMintInfo(await mint.fetchMintInfo(), {
      onTokens: async (tokens, origin) => {
        // poll() and restore() persist their own tokens before installing the provider.
        if (origin !== 'refresh' || this.sessions.get(mintUrl)?.auth !== auth) return;
        // This write belongs to an already admitted SDK call, even during disposal.
        await this.track(
          this.lock.run(mintUrl, async () => {
            const active = this.sessions.get(mintUrl);
            // setCAT drops the SDK refresh grant, even when the CAT value is unchanged.
            if (active?.auth !== auth || active.catVersion !== 0) return;
            const refreshed = await this.authSessionService.refreshSession(
              mintUrl,
              active.accessToken,
              tokens,
            );
            active.accessToken = refreshed.accessToken;
            this.authSessionService.emitUpdated(mintUrl);
          }),
        ).catch(() => this.logger?.error('Failed to persist refreshed auth session', { mintUrl }));
      },
    });
    auth.attachOIDC(oidc);
    return oidc;
  }

  private install(session: AuthSession, auth: AuthManager): void {
    const { mintUrl, accessToken } = session;
    auth.importPool(session.batPool ?? []);
    const current = () => !this.closed && this.sessions.get(mintUrl) === active;
    const provider: AuthProvider = {
      getBlindAuthToken: (input) =>
        this.changePool(mintUrl, active, 1, (manager) => manager.getBlindAuthToken(input)),
      ensure: (min) => this.changePool(mintUrl, active, min, (manager) => manager.ensure(min)),
      getCAT: () => (current() ? auth.getCAT() : undefined),
      setCAT: (cat) => {
        if (!current()) return;
        active.catVersion++;
        auth.setCAT(cat);
        // Never hand the replacement credential to a refill already in flight.
        if (active.pool !== auth) active.pool.setCAT(undefined);
      },
      ensureCAT: async (minValiditySec) => {
        if (!current()) return undefined;
        const cat = await this.track(auth.ensureCAT(minValiditySec));
        return current() && cat === auth.getCAT() ? cat : undefined;
      },
    };
    const active = { auth, accessToken, catVersion: 0, pool: auth, provider };
    this.sessions.set(mintUrl, active);
    this.mintAdapter.setAuthProvider(mintUrl, provider);
  }

  /** Sign or replenish outside the transaction. Never expose a BAT before its removal commits. */
  private changePool<T>(
    mintUrl: string,
    active: ActiveSession,
    minimum: number,
    use: (pool: AuthManager) => Promise<T>,
  ): Promise<T> {
    const { auth, catVersion } = active;
    return this.run(mintUrl, async () => {
      if (this.sessions.get(mintUrl) !== active)
        throw new AuthSessionError(mintUrl, 'Auth provider is no longer active');
      const previous = await this.authSessionService.getSession(mintUrl);
      if (previous?.accessToken !== active.accessToken)
        throw new AuthSessionError(mintUrl, 'Auth session changed, restore it before retrying');

      active.pool.importPool(previous.batPool ?? []);
      const size = active.pool.poolSize;
      // rc.15 caches even an incomplete keychain. Start each refill with fresh auth
      // keys, keeping the original manager as the OIDC credential owner.
      if (size < minimum) {
        const cat = await auth.ensureCAT();
        if (catVersion !== active.catVersion)
          throw new AuthSessionError(mintUrl, 'Credential changed during blind auth refill');
        active.pool = new AuthManager(mintUrl);
        active.pool.importPool(previous.batPool ?? []);
        active.pool.setCAT(cat);
      }
      try {
        const result = await use(active.pool);
        if (size < minimum || active.pool.poolSize !== size)
          await this.authSessionService.updateBatPool(previous, active.pool.exportPool());
        return result;
      } catch (error) {
        active.pool.importPool(previous.batPool ?? []);
        throw error;
      }
    });
  }
}
