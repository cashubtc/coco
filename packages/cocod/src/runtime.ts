import { generateMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import {
  CocoInitializationError,
  normalizeMintUrl,
  type Logger,
  type Manager,
} from '@cashu/coco-core';
import type { NPCAccountApi } from 'coco-cashu-plugin-npc';

import {
  CONFIG_FILE,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  SALT_FILE,
  type WalletConfig,
} from './utils/config.js';
import { decryptMnemonic, encryptMnemonic } from './utils/crypto.js';
import {
  CocoSessionStartupError,
  initializeWallet as initializeCocoSession,
} from './utils/wallet.js';
import { ensurePrivateStateDirectory, ensureSecretFile, writeSecretFile } from './utils/files.js';
import { CocodRuntimeError, type CocodRuntimeErrorCode } from './runtime-error.js';

export { CocodRuntimeError } from './runtime-error.js';

export type CocoSessionState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';

export interface CocodStatus {
  wallet: {
    configuredAt: string;
    mintUrl: string;
  } | null;
  seedAccess: {
    state: 'locked' | 'available';
    requiresPassphrase: boolean;
  } | null;
  cocoSession: {
    state: CocoSessionState;
    startedAt: string | null;
    lastFailure: {
      code: string;
      message: string;
      occurredAt: string;
    } | null;
  };
}

export interface RunningCocoSession {
  manager: Manager;
  mintUrl: string;
  npcAccount: NPCAccountApi;
}

export interface InitializeWalletInput {
  mnemonic?: string;
  passphrase?: string;
  mintUrl?: string;
}

export interface InitializeWalletResult {
  mnemonic: string;
  requiresPassphrase: boolean;
}

/** Per-request Wallet-unlocking material used only to authorize recovery export. */
export interface WalletRecoveryMaterialInput {
  passphrase?: string;
}

export interface SessionStartTransition {
  /** Resolves after Seed Access is acquired and the session enters `starting`. */
  accepted: Promise<void>;
  /** Resolves after the session reaches `running`. */
  completion: Promise<void>;
}

interface CocodRuntimeOptions {
  configFile?: string;
  saltFile?: string;
  stopTimeoutMs?: number;
  logger?: Logger;
  initializeSession?: (
    config: WalletConfig,
    passphrase: string | undefined,
    logger: Logger | undefined,
  ) => Promise<RunningCocoSession>;
}

/**
 * Owns cocod's Wallet, Wallet Seed Access, and Coco Session lifecycle independently of transport.
 */
export class CocodRuntime {
  private readonly configFile: string;
  private readonly saltFile: string;
  private readonly logger?: Logger;
  private readonly initializeSession: NonNullable<CocodRuntimeOptions['initializeSession']>;
  private readonly stopTimeoutMs: number;

  private walletConfig: WalletConfig | null = null;
  private seedAccessAvailable = false;
  private session: RunningCocoSession | null = null;
  private sessionState: CocoSessionState = 'stopped';
  private startedAt: string | null = null;
  private lastFailure: CocodStatus['cocoSession']['lastFailure'] = null;
  private initializeInProgress = false;
  private startTransition: SessionStartTransition | null = null;
  private stopPromise: Promise<void> | null = null;
  private timedOutCleanup?: Promise<void>;
  private readonly sessionWork = new Set<Promise<unknown>>();
  private sessionEnd = new AbortController();

  private constructor(options: CocodRuntimeOptions = {}) {
    this.configFile = options.configFile ?? CONFIG_FILE;
    this.saltFile = options.saltFile ?? SALT_FILE;
    this.logger = options.logger;
    this.initializeSession = options.initializeSession ?? initializeCocoSession;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    if (!Number.isFinite(this.stopTimeoutMs) || this.stopTimeoutMs <= 0) {
      throw new Error('stopTimeoutMs must be a positive finite number');
    }
  }

  static async load(options: CocodRuntimeOptions = {}): Promise<CocodRuntime> {
    const runtime = new CocodRuntime(options);
    await runtime.loadWalletConfiguration();
    return runtime;
  }

  /**
   * Applies cocod's unattended-start policy after the process listener is reachable. A missing or
   * passphrase-protected Wallet deliberately produces no transition.
   */
  startUnattendedSession(): SessionStartTransition | null {
    if (!this.walletConfig || this.walletConfig.encrypted) {
      return null;
    }
    return this.startSession();
  }

  getStatus(): CocodStatus {
    const config = this.walletConfig;
    return {
      wallet: config
        ? {
            configuredAt: config.createdAt,
            mintUrl: config.mintUrl,
          }
        : null,
      seedAccess: config
        ? {
            state: this.seedAccessAvailable ? 'available' : 'locked',
            requiresPassphrase: config.encrypted,
          }
        : null,
      cocoSession: {
        state: this.sessionState,
        startedAt: this.startedAt,
        lastFailure: this.lastFailure,
      },
    };
  }

  getRunningSession(): RunningCocoSession | null {
    return this.sessionState === 'running' ? this.session : null;
  }

  /**
   * Admit a Wallet action only while running. Track the work, including failed requests,
   * until the handler settles. Streams use the signal to close after returning their response.
   */
  runWithSession<T>(
    action: (session: RunningCocoSession, stopping: AbortSignal) => T | Promise<T>,
  ): Promise<T> | null {
    const session = this.getRunningSession();
    if (!session) return null;

    // Register before invoking user code, even when it synchronously requests a stop.
    const { signal } = this.sessionEnd;
    const task = Promise.resolve()
      .then(() => action(session, signal))
      .finally(() => this.sessionWork.delete(task));
    this.sessionWork.add(task);
    return task;
  }

  /**
   * Retrieves Wallet Recovery Material without changing Wallet Seed Access or Coco Session state.
   * Protected Wallets validate and decrypt from configuration on every call.
   */
  async getWalletRecoveryMaterial(input: WalletRecoveryMaterialInput = {}): Promise<string> {
    const config = this.walletConfig;
    if (!config) {
      throw new CocodRuntimeError('wallet_not_configured', 'Wallet is not initialized');
    }
    if (config.encrypted) {
      if (!input.passphrase) {
        throw new CocodRuntimeError(
          'passphrase_required',
          'Passphrase required for encrypted wallet',
        );
      }
      return this.decryptWalletMnemonic(config, input.passphrase);
    }
    return config.mnemonic;
  }

  async initializeWallet(input: InitializeWalletInput): Promise<InitializeWalletResult> {
    if (this.walletConfig || this.initializeInProgress) {
      throw new CocodRuntimeError('wallet_already_configured', 'Wallet already initialized');
    }

    const mnemonic = input.mnemonic ?? generateMnemonic(wordlist, 256);
    if (!validateMnemonic(mnemonic, wordlist)) {
      throw new CocodRuntimeError('invalid_mnemonic', 'Invalid mnemonic');
    }

    this.initializeInProgress = true;
    try {
      const passphrase = input.passphrase || undefined;
      const mintUrl = normalizeConfiguredMintUrl(
        input.mintUrl || 'https://mint.minibits.cash/Bitcoin',
      );
      const createdAt = new Date().toISOString();
      let config: WalletConfig;

      if (passphrase) {
        const { ciphertext, salt } = await encryptMnemonic(mnemonic, passphrase);
        await writeSecretFile(this.saltFile, salt);
        config = {
          version: 1,
          mnemonic: ciphertext,
          encrypted: true,
          mintUrl,
          createdAt,
        };
      } else {
        config = {
          version: 1,
          mnemonic,
          encrypted: false,
          mintUrl,
          createdAt,
        };
      }

      await writeSecretFile(this.configFile, JSON.stringify(config, null, 2));
      this.walletConfig = config;
      this.seedAccessAvailable = !config.encrypted;
      this.lastFailure = null;

      if (!config.encrypted) {
        const transition = this.startSession();
        void transition.completion.catch((error) => {
          this.logger?.error('Coco Session failed to start after Wallet initialization', {
            error,
          });
        });
        await transition.accepted;
      }

      return { mnemonic, requiresPassphrase: config.encrypted };
    } finally {
      this.initializeInProgress = false;
    }
  }

  startSession(input: { passphrase?: string } = {}): SessionStartTransition {
    if (!this.walletConfig) {
      throw new CocodRuntimeError('wallet_not_configured', 'Wallet is not initialized');
    }
    if (this.sessionState === 'stopping') {
      throw new CocodRuntimeError('session_transition_in_progress', 'Coco Session is stopping');
    }
    if (this.sessionState === 'failed') {
      throw new CocodRuntimeError('session_restart_required', 'Cocod process restart required');
    }
    const config = this.walletConfig;
    if (config.encrypted && !input.passphrase) {
      throw new CocodRuntimeError(
        'passphrase_required',
        'Passphrase required for encrypted wallet',
      );
    }
    if (this.sessionState === 'running') {
      return config.encrypted
        ? completedAfter(this.validatePassphrase(config, input.passphrase!))
        : completedStartTransition();
    }
    if (this.startTransition) {
      return config.encrypted
        ? followAfter(this.validatePassphrase(config, input.passphrase!), this.startTransition)
        : this.startTransition;
    }

    this.startedAt = null;
    if (!config.encrypted) {
      this.sessionState = 'starting';
    }

    const preparedConfig = config.encrypted
      ? this.acquireSeedAccess(config, input.passphrase!)
      : Promise.resolve(config);
    const accepted = preparedConfig.then(() => undefined);
    void accepted.catch(() => {});
    const transition: SessionStartTransition = {
      accepted,
      completion: Promise.resolve(),
    };
    transition.completion = preparedConfig
      .then((sessionConfig) => this.initializeSession(sessionConfig, undefined, this.logger))
      .then((session) => {
        this.session = session;
        if (!this.stopPromise && !this.timedOutCleanup && this.sessionState !== 'failed') {
          this.sessionEnd = new AbortController();
          this.sessionState = 'running';
          this.startedAt = new Date().toISOString();
          this.lastFailure = null;
        }
      })
      .catch((error: unknown) => {
        const cleanupUnconfirmed = cleanupWasUnconfirmed(error);
        const unlockFailed =
          error instanceof CocodRuntimeError && error.code === 'wallet_unlock_failed';
        this.session = null;
        this.sessionState = cleanupUnconfirmed || this.timedOutCleanup ? 'failed' : 'stopped';
        if (config.encrypted) {
          this.seedAccessAvailable = false;
        }
        this.startedAt = null;
        if (!unlockFailed && !this.timedOutCleanup) {
          this.lastFailure = {
            code: 'session_start_failed',
            message: 'Coco Session failed to start',
            occurredAt: new Date().toISOString(),
          };
        }
        throw error;
      })
      .finally(() => {
        this.startTransition = null;
      });

    this.startTransition = transition;
    return transition;
  }

  stopSession(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (this.sessionState === 'stopped' && !this.startTransition) {
      return Promise.resolve();
    }
    if (this.sessionState === 'failed') {
      throw new CocodRuntimeError('session_restart_required', 'Cocod process restart required');
    }

    this.sessionState = 'stopping';
    const stop = this.enforceStopDeadline(this.stopAfterPendingStart()).finally(() => {
      this.stopPromise = null;
    });
    this.stopPromise = stop;
    this.sessionEnd.abort();
    return stop;
  }

  async dispose(): Promise<void> {
    // A deadline quarantines the Session. Process shutdown must join the original drain.
    if (this.timedOutCleanup) return this.timedOutCleanup;
    if (this.sessionState === 'failed') {
      if (this.session) {
        await this.session.manager.dispose();
      }
      return;
    }
    await this.stopSession();
  }

  private async loadWalletConfiguration(): Promise<void> {
    await ensurePrivateStateDirectory(this.configFile);
    if (!(await Bun.file(this.configFile).exists())) {
      return;
    }

    await ensureSecretFile(this.configFile);
    const contents = await Bun.file(this.configFile).text();
    let value: unknown;
    try {
      value = JSON.parse(contents);
    } catch (error) {
      throw new CocodRuntimeError('invalid_wallet_config', 'Invalid Wallet configuration', {
        cause: error,
      });
    }
    const parsed = parseWalletConfig(value);
    if (parsed.encrypted && !(await Bun.file(this.saltFile).exists())) {
      throw new CocodRuntimeError(
        'invalid_wallet_config',
        'Encrypted Wallet configuration is missing its salt',
      );
    }
    if (parsed.encrypted) {
      await ensureSecretFile(this.saltFile);
      const salt = await Bun.file(this.saltFile).text();
      if (!isCanonicalBase64(salt, 16, 16)) {
        throw new CocodRuntimeError('invalid_wallet_config', 'Invalid Wallet encryption salt');
      }
    }

    this.walletConfig = parsed;
    this.seedAccessAvailable = !parsed.encrypted;
  }

  private async acquireSeedAccess(config: WalletConfig, passphrase: string): Promise<WalletConfig> {
    const mnemonic = await this.decryptWalletMnemonic(config, passphrase);

    if (this.timedOutCleanup || this.sessionState === 'failed') {
      throw new CocodRuntimeError('session_restart_required', 'Cocod process restart required');
    }

    this.seedAccessAvailable = true;
    if (!this.stopPromise) {
      this.sessionState = 'starting';
    }
    return { ...config, mnemonic, encrypted: false };
  }

  private async validatePassphrase(config: WalletConfig, passphrase: string): Promise<void> {
    await this.decryptWalletMnemonic(config, passphrase);
  }

  private async decryptWalletMnemonic(config: WalletConfig, passphrase: string): Promise<string> {
    try {
      const salt = await Bun.file(this.saltFile).text();
      return await decryptMnemonic(config.mnemonic, passphrase, salt);
    } catch (error) {
      throw new CocodRuntimeError('wallet_unlock_failed', 'Wallet unlock failed', {
        cause: error,
      });
    }
  }

  private async stopAfterPendingStart(): Promise<void> {
    if (this.startTransition) {
      try {
        await this.startTransition.completion;
      } catch (error) {
        if (this.sessionState === 'failed') {
          throw error;
        }
        return;
      }
    }

    if (!this.session) {
      if (!this.timedOutCleanup) {
        this.sessionState = 'stopped';
        this.startedAt = null;
      }
      return;
    }

    try {
      await Promise.allSettled(this.sessionWork);
      await this.session.manager.dispose();
      this.session = null;
      if (!this.timedOutCleanup) {
        this.sessionState = 'stopped';
        this.seedAccessAvailable = this.walletConfig?.encrypted === false;
        this.startedAt = null;
      }
    } catch (error) {
      this.sessionState = 'failed';
      this.seedAccessAvailable = this.walletConfig?.encrypted === false;
      this.lastFailure = {
        code: 'session_stop_failed',
        message: 'Coco Session failed to stop cleanly',
        occurredAt: new Date().toISOString(),
      };
      throw error;
    }
  }

  /**
   * Quarantines the runtime when cleanup misses its deadline. The raced cleanup promise is not
   * cancelled and may settle later, so every late start/stop continuation checks
   * `timedOutCleanup` before publishing state or reacquiring Seed Access.
   */
  private async enforceStopDeadline(completion: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.timedOutCleanup = completion;
        this.sessionState = 'failed';
        this.seedAccessAvailable = this.walletConfig?.encrypted === false;
        this.startedAt = null;
        this.lastFailure = {
          code: 'session_stop_failed',
          message: 'Coco Session failed to stop cleanly',
          occurredAt: new Date().toISOString(),
        };
        reject(new CocodRuntimeError('session_restart_required', 'Cocod process restart required'));
      }, this.stopTimeoutMs);
    });

    try {
      await Promise.race([completion, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}

function parseWalletConfig(value: unknown): WalletConfig {
  if (!value || typeof value !== 'object') {
    throw invalidWalletConfig();
  }
  const config = value as Partial<WalletConfig>;
  if (
    config.version !== 1 ||
    typeof config.mnemonic !== 'string' ||
    typeof config.encrypted !== 'boolean' ||
    typeof config.mintUrl !== 'string' ||
    typeof config.createdAt !== 'string' ||
    !isRfc3339Utc(config.createdAt)
  ) {
    throw invalidWalletConfig();
  }
  if (config.encrypted) {
    if (!isCanonicalBase64(config.mnemonic, 28)) {
      throw invalidWalletConfig();
    }
  } else if (!validateMnemonic(config.mnemonic, wordlist)) {
    throw invalidWalletConfig();
  }

  return {
    version: 1,
    mnemonic: config.mnemonic,
    encrypted: config.encrypted,
    mintUrl: normalizeConfiguredMintUrl(config.mintUrl, 'invalid_wallet_config'),
    createdAt: config.createdAt,
  };
}

function cleanupWasUnconfirmed(error: unknown): boolean {
  return (
    (error instanceof CocoInitializationError || error instanceof CocoSessionStartupError) &&
    error.cleanupState === 'unconfirmed'
  );
}

function completedStartTransition(): SessionStartTransition {
  const completed = Promise.resolve();
  return { accepted: completed, completion: completed };
}

function completedAfter(validation: Promise<void>): SessionStartTransition {
  return { accepted: validation, completion: validation };
}

function followAfter(
  validation: Promise<void>,
  transition: SessionStartTransition,
): SessionStartTransition {
  const accepted = validation.then(() => transition.accepted);
  const completion = accepted.then(() => transition.completion);
  void completion.catch(() => {});
  return {
    accepted,
    completion,
  };
}

function normalizeConfiguredMintUrl(
  value: string,
  code: CocodRuntimeErrorCode = 'invalid_mint_url',
): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Mint URL must use HTTP or HTTPS');
    }
    return normalizeMintUrl(value);
  } catch (error) {
    throw new CocodRuntimeError(code, 'Invalid mint URL', { cause: error });
  }
}

function invalidWalletConfig(): CocodRuntimeError {
  return new CocodRuntimeError('invalid_wallet_config', 'Invalid Wallet configuration');
}

function isRfc3339Utc(value: string): boolean {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    return false;
  }
  return new Date(value).toISOString() === value;
}

function isCanonicalBase64(value: string, minimumBytes: number, exactBytes?: number): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    return false;
  }
  const decoded = Buffer.from(value, 'base64');
  return (
    decoded.length >= minimumBytes &&
    (exactBytes === undefined || decoded.length === exactBytes) &&
    decoded.toString('base64') === value
  );
}
