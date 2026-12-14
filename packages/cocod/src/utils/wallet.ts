import { initializeCoco, ConsoleLogger, type Logger, type Manager } from '@cashu/coco-core';
import { SqliteRepositories } from '@cashu/coco-sqlite-bun';
import { Database } from 'bun:sqlite';
import { mnemonicToSeedSync } from '@scure/bip39';
import { NPCPlugin, type NPCAccountApi } from 'coco-cashu-plugin-npc';
import { privateKeyFromSeedWords } from 'nostr-tools/nip06';
import { finalizeEvent, type EventTemplate } from 'nostr-tools';
import { DB_FILE, type WalletConfig } from './config.js';
import { ensureSecretFile } from './files.js';

export interface RunningCocoSession {
  manager: Manager;
  mintUrl: string;
  npcAccount: NPCAccountApi;
}

/** Reports whether cocod could clean up a failed post-Coco session initialization step. */
export class CocoSessionStartupError extends Error {
  constructor(
    message: string,
    readonly cleanupState: 'confirmed' | 'unconfirmed',
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = 'CocoSessionStartupError';
  }
}

/** The configured Mint is trusted on first registration. Trust changes belong to the Wallet. */
export async function registerConfiguredMint(manager: Manager, mintUrl: string): Promise<void> {
  const known = await manager.mint.getAllMints();
  if (!known.some((mint) => mint.mintUrl === mintUrl)) {
    await manager.mint.addMint(mintUrl, { trusted: true });
  }
}

/** Storage belongs to the runtime. Already-started proof checks can outlive a Session (ADR-0014). */
export function createSessionInitializer(logger?: Logger) {
  let repo: SqliteRepositories | undefined;
  return async (config: WalletConfig): Promise<RunningCocoSession> => {
    if (config.encrypted) throw new Error('Wallet Seed Access is locked');
    if (!repo) {
      await ensureSecretFile(DB_FILE);
      repo = new SqliteRepositories({ database: new Database(DB_FILE) });
    }
    return initializeWallet(config, repo, logger);
  };
}

async function initializeWallet(
  config: WalletConfig,
  repo: SqliteRepositories,
  logger?: Logger,
): Promise<RunningCocoSession> {
  const seed = mnemonicToSeedSync(config.mnemonic);
  const walletLogger = logger?.child?.({ component: 'coco' }) ?? logger;
  const cocoLogger = walletLogger ?? new ConsoleLogger('Coco', { level: 'info' });
  const sk = privateKeyFromSeedWords(config.mnemonic);
  const signer = async (t: EventTemplate) => finalizeEvent(t, sk);
  const npcPlugin = new NPCPlugin({
    // npub.cash is a marketing redirect that does not speak the sync protocol
    defaultBaseUrl: 'https://npubx.cash',
    logger: cocoLogger,
  });
  const coco = await initializeCoco({
    repo,
    seedGetter: async () => seed,
    logger: cocoLogger,
    plugins: [npcPlugin],
  });
  try {
    await registerConfiguredMint(coco, config.mintUrl);
    const npcAccount = await npcPlugin.addAccount({
      id: 'default',
      signer,
      useWebsocket: true,
    });

    return { manager: coco, mintUrl: config.mintUrl, npcAccount };
  } catch (error) {
    try {
      await coco.dispose();
    } catch (cleanupError) {
      throw new CocoSessionStartupError(
        'Coco Session startup and cleanup failed',
        'unconfirmed',
        new AggregateError([error, cleanupError]),
      );
    }
    throw new CocoSessionStartupError('Coco Session startup failed', 'confirmed', error);
  }
}
