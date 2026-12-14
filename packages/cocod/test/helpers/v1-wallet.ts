import { Database } from 'bun:sqlite';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Amount, type SendOperation, initializeCoco, type Manager } from '@cashu/coco-core';
import { SqliteRepositories } from '@cashu/coco-sqlite-bun';

import {
  AdministrativeCredential,
  loadClientCredential,
  type ClientCapability,
} from '../../src/credentials.js';
import type { AppLogger } from '../../src/utils/logger.js';
import { buildFallbackHandler, buildRoutes, createRouteHandlers } from '../../src/routes.js';
import { CocodRuntime } from '../../src/runtime.js';
import { registerConfiguredMint } from '../../src/utils/wallet.js';
import { mnemonicToSeedSync } from '@scure/bip39';
import { NPCPlugin } from 'coco-cashu-plugin-npc';
import { privateKeyFromSeedWords } from 'nostr-tools/nip06';
import { finalizeEvent, type EventTemplate } from 'nostr-tools';
import {
  buildV1FallbackHandler,
  buildV1Routes,
  createV1RouteDefinitions,
} from '../../src/v1/http.js';
import { startFakeMint, type FakeMint } from './fake-mint.js';
import { startTcpTestServer } from './tcp.js';

export const UNREACHABLE_MINT = 'http://127.0.0.1:1';

const cleanups: Array<() => Promise<void>> = [];

export async function cleanupWalletHarnesses() {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export interface WalletHarness {
  home: string;
  manager: Manager;
  database: Database;
  repositories: SqliteRepositories;
  mint: FakeMint;
  runtime: CocodRuntime;
  call(
    method: 'GET' | 'POST',
    path: string,
    options?: { body?: unknown; headers?: Record<string, string>; credential?: string | null },
  ): Promise<Response>;
  readOnlyCredential(): Promise<string>;
  setCapabilities(capabilities: ClientCapability[]): Promise<void>;
  rotate(): Promise<string>;
  clientCredentialFile: string;
  url: string;
  adminCredential: string;
}

export function addWalletCleanup(cleanup: () => Promise<void>) {
  cleanups.push(cleanup);
}

/** Default to explicit commands for deterministic protocol tests. Use daemon defaults for recovery. */
export async function startWalletHarness(
  options: {
    mintUrl?: string;
    registerMint?: boolean;
    background?: boolean;
    passphrase?: string;
    npcBaseUrl?: string;
    eventKeepAliveIntervalMs?: number;
    uninitialized?: boolean;
    logger?: AppLogger;
    isAcceptingWork?: () => boolean;
  } = {},
): Promise<WalletHarness> {
  const directory = await mkdtemp(join(tmpdir(), 'cocod-v1-wallet-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const mint: FakeMint = options.mintUrl
    ? { url: options.mintUrl, requests: [], stop: async () => {} }
    : startFakeMint();
  cleanups.push(() => mint.stop());

  let database: Database;
  let repositories: SqliteRepositories;
  const runtime = await CocodRuntime.load({
    configFile: join(directory, 'config.json'),
    saltFile: join(directory, 'salt'),
    initializeSession: async (config) => {
      database?.close();
      database = new Database(join(directory, 'wallet.sqlite'));
      repositories = new SqliteRepositories({ database });
      const seed = mnemonicToSeedSync(config.mnemonic);
      const npc = new NPCPlugin({ defaultBaseUrl: options.npcBaseUrl ?? UNREACHABLE_MINT });
      const manager = await initializeCoco({
        repo: repositories,
        seedGetter: async () => seed,
        plugins: [npc],
        ...(options.background
          ? {}
          : {
              requestRateLimit: { disabled: true },
              watchers: {
                mintOperationWatcher: { disabled: true },
                proofStateWatcher: { disabled: true },
                meltQuoteWatcher: { disabled: true },
              },
              processors: {
                mintOperationProcessor: { disabled: true },
                meltSettlementProcessor: { disabled: true },
                mintSwapOperationProcessor: { disabled: true },
              },
            }),
      });
      try {
        if (options.registerMint) await registerConfiguredMint(manager, config.mintUrl);
        const sk = privateKeyFromSeedWords(config.mnemonic);
        const npcAccount = await npc.addAccount({
          id: 'default',
          signer: async (event: EventTemplate) => finalizeEvent(event, sk),
          useWebsocket: false,
          autoStart: false,
        });
        return { manager, mintUrl: config.mintUrl, npcAccount };
      } catch (error) {
        await manager.dispose();
        throw error;
      }
    },
  });
  cleanups.push(async () => database?.close());
  cleanups.push(() => runtime.dispose());
  if (!options.uninitialized) {
    await runtime.initializeWallet({ mintUrl: mint.url, passphrase: options.passphrase });
    await runtime.startSession({ passphrase: options.passphrase }).completion;
  }

  const credentialDirectory = join(directory, '.cocod', 'credentials');
  const paths = {
    credentialDirectory,
    verifierFile: join(credentialDirectory, 'current', 'verifier.json'),
    clientCredentialFile: join(credentialDirectory, 'current', 'client'),
  };
  const credentials = await AdministrativeCredential.loadOrBootstrap(paths);
  const adminCredential = await loadClientCredential(paths.clientCredentialFile);
  const shutdown = { request: () => Promise.reject(new Error('unexpected')) };
  const availability = { isAcceptingWork: options.isAcceptingWork };
  const server = startTcpTestServer({
    routes: {
      ...buildRoutes(
        createRouteHandlers(runtime),
        runtime,
        credentials,
        options.logger,
        availability,
      ),
      ...buildV1Routes(
        createV1RouteDefinitions(runtime, '0.0.17', shutdown, options.logger, {
          eventKeepAliveIntervalMs: options.eventKeepAliveIntervalMs,
        }),
        credentials,
        options.logger,
        availability,
      ),
    },
    fetch: buildV1FallbackHandler(
      credentials,
      buildFallbackHandler(runtime, credentials, options.logger, availability),
    ),
  });
  cleanups.push(() => server.stop(true));
  const url = server.url.toString().replace(/\/$/, '');

  async function setCapabilities(capabilities: ClientCapability[]) {
    const state = JSON.parse(await readFile(paths.verifierFile, 'utf8'));
    const temporary = paths.verifierFile + '.next';
    await writeFile(temporary, JSON.stringify({ ...state, capabilities }), { mode: 0o600 });
    await rename(temporary, paths.verifierFile);
  }

  return {
    home: directory,
    runtime,
    get manager() {
      const session = runtime.getRunningSession();
      if (!session) throw new Error('Expected a running Coco Session');
      return session.manager;
    },
    get database() {
      return database;
    },
    get repositories() {
      return repositories;
    },
    mint,
    url,
    adminCredential,
    clientCredentialFile: paths.clientCredentialFile,
    call: (method, path, callOptions = {}) =>
      fetch(`${url}${path}`, {
        method,
        headers: {
          ...(callOptions.credential === null
            ? {}
            : { Authorization: `Bearer ${callOptions.credential ?? adminCredential}` }),
          ...(callOptions.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...callOptions.headers,
        },
        ...(callOptions.body !== undefined ? { body: JSON.stringify(callOptions.body) } : {}),
      }),
    setCapabilities,
    rotate: async () => {
      await credentials.rotate();
      return loadClientCredential(paths.clientCredentialFile);
    },
    readOnlyCredential: async () => {
      await setCapabilities(['wallet:read']);
      return adminCredential;
    },
  };
}

export async function errorOf(response: Response) {
  return ((await response.json()) as { error: Record<string, unknown> }).error;
}

export function rolledBackSend(mintUrl: string): SendOperation {
  return {
    id: 'send-rolled-back',
    state: 'rolled_back',
    mintUrl,
    amount: Amount.from(5),
    unit: 'sat',
    method: 'default',
    methodData: {},
    createdAt: 1_000,
    updatedAt: 2_000,
    needsSwap: false,
    fee: Amount.from(0),
    inputAmount: Amount.from(5),
    inputProofSecrets: [],
    token: { mint: mintUrl, unit: 'sat', proofs: [] },
  };
}
