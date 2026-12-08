import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveKeysetId, type Wallet } from '@cashu/cashu-ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import {
  CocoRestoreInitializationError,
  initializeCoco,
  initializeCocoWithRestore,
  Manager,
  type CocoConfig,
} from '../../Manager.ts';
import type { WalletRestoreKeysetResult } from '../../api/WalletApi.ts';
import type { Plugin } from '../../plugin.ts';
import type { Repositories } from '../../repositories/index.ts';
import { MemoryRepositories } from '../../repositories/memory';
import { MintService } from '../../services/MintService.ts';
import { WalletService } from '../../services/WalletService.ts';
import type { MintInfo } from '../../types.ts';

const mintUrl = 'https://restore-initializer.test';
const keypairs = {
  '1': '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
};
const satKeysetId = deriveKeysetId(keypairs, { unit: 'sat' });
const usdKeysetId = deriveKeysetId(keypairs, { unit: 'usd' });
const keysets = [
  { id: satKeysetId, unit: 'sat' },
  { id: usdKeysetId, unit: 'usd' },
];

/** Highest restored counter per keyset, or the error its batch restore throws. */
type KeysetOutcomes = Record<string, number | Error>;

const runtime = {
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
} satisfies Pick<CocoConfig, 'watchers' | 'processors'>;

/** Replace the mint's network boundary; Manager, Restore transitions and storage stay real. */
function installRestoreMint(repo: Repositories, events: string[], outcomes: KeysetOutcomes) {
  const addMintByUrl = spyOn(MintService.prototype, 'addMintByUrl').mockImplementation(
    async (url: string, options?: { trusted?: boolean }) => {
      events.push('mint:add');
      const now = Math.floor(Date.now() / 1000);
      await repo.mintRepository.addNewMint({
        mintUrl: url,
        name: url,
        mintInfo: {
          name: 'Restore Test Mint',
          version: '1.0.0',
          pubkey: '',
          contact: [],
          nuts: {},
        } as unknown as MintInfo,
        trusted: options?.trusted ?? false,
        createdAt: now,
        updatedAt: now,
      });
      for (const { id, unit } of keysets) {
        await repo.keysetRepository.addKeyset({
          mintUrl: url,
          id,
          unit,
          keypairs,
          active: true,
          feePpk: 0,
        });
      }
      const mint = (await repo.mintRepository.getMintByUrl(url))!;
      return { mint, keysets: await repo.keysetRepository.getKeysetsByMintUrl(url) };
    },
  );
  spyOn(WalletService.prototype, 'getWallet').mockImplementation(
    async () =>
      ({
        batchRestore: async ({ keysetId }: { keysetId: string }) => {
          events.push(`restore:${keysetId}`);
          const outcome = outcomes[keysetId];
          if (outcome instanceof Error) throw outcome;
          return { proofs: [], lastCounterWithSignature: outcome };
        },
        checkProofsStates: async () => [],
      }) as unknown as Wallet,
  );
  return { addMintByUrl };
}

function probePlugin(events: string[]) {
  const plugin = {
    name: 'restore-probe',
    required: [] as const,
    onInit: mock(() => {
      events.push('plugin:init');
    }),
    onReady: mock(() => {
      events.push('plugin:ready');
    }),
    onDispose: mock(() => {
      events.push('plugin:dispose');
    }),
  };
  return plugin satisfies Plugin<readonly []>;
}

const seed = async () => new Uint8Array(32).fill(7);

async function counterOf(repo: Repositories, keysetId: string): Promise<number | null> {
  return (await repo.counterRepository.getCounter(mintUrl, keysetId))?.counter ?? null;
}

describe('initializeCocoWithRestore', () => {
  const managers: Manager[] = [];
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
    mock.restore();
  });

  it('restores every selected keyset before plugins, owners and Operation Recovery start', async () => {
    const repo = new MemoryRepositories();
    const events: string[] = [];
    installRestoreMint(repo, events, { [satKeysetId]: 4, [usdKeysetId]: 9 });
    spyOn(Manager.prototype, 'recoverPendingMintOperations').mockImplementation(async () => {
      events.push('recovery');
    });
    const plugin = probePlugin(events);
    const progress: WalletRestoreKeysetResult[] = [];

    const manager = await initializeCocoWithRestore(
      { repo, seedGetter: seed, plugins: [plugin], ...runtime },
      { mints: [{ mintUrl }], onKeysetProgress: (result) => progress.push(result) },
    );
    managers.push(manager);

    expect(events[0]).toBe('mint:add');
    expect(events.slice(1, 3).sort()).toEqual(
      [`restore:${satKeysetId}`, `restore:${usdKeysetId}`].sort(),
    );
    expect(events.slice(3)).toEqual(['plugin:init', 'plugin:ready', 'recovery']);
    expect(progress.map(({ status }) => status)).toEqual(['restored', 'restored']);
    expect(await counterOf(repo, satKeysetId)).toBe(5);
    expect(await counterOf(repo, usdKeysetId)).toBe(10);
    expect((await repo.mintRepository.getMintByUrl(mintUrl))?.trusted).toBe(true);
  });

  it('decides startup from its own report, not from the progress callback copy', async () => {
    const repo = new MemoryRepositories();
    const events: string[] = [];
    installRestoreMint(repo, events, {
      [satKeysetId]: 2,
      [usdKeysetId]: new Error('mint unavailable'),
    });
    const plugin = probePlugin(events);

    const failure = await initializeCocoWithRestore(
      { repo, seedGetter: seed, plugins: [plugin], ...runtime },
      {
        mints: [{ mintUrl }],
        onKeysetProgress: (result) => {
          // A caller rewriting the outcome must not let a failed Restore proceed.
          (result as { status: string }).status = 'restored';
          delete result.error;
        },
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CocoRestoreInitializationError);
    const { restoreReports, cleanupState } = failure as CocoRestoreInitializationError;
    expect(cleanupState).toBe('confirmed');
    const statuses = Object.fromEntries(
      restoreReports[0]!.keysets.map(({ keysetId, status }) => [keysetId, status]),
    );
    expect(statuses).toEqual({ [satKeysetId]: 'restored', [usdKeysetId]: 'failed' });
    expect(
      restoreReports[0]!.keysets.find(({ status }) => status === 'failed')?.error?.message,
    ).toBe('mint unavailable');
    expect(plugin.onInit).not.toHaveBeenCalled();
    expect(plugin.onDispose).not.toHaveBeenCalled();
  });

  it('proceeds when the progress callback marks a restored keyset as failed', async () => {
    const repo = new MemoryRepositories();
    installRestoreMint(repo, [], { [satKeysetId]: 1, [usdKeysetId]: 1 });

    const manager = await initializeCocoWithRestore(
      { repo, seedGetter: seed, ...runtime },
      {
        mints: [{ mintUrl }],
        onKeysetProgress: (result) => {
          (result as { status: string }).status = 'failed';
        },
      },
    );
    managers.push(manager);
  });

  it('does not add or trust a mint when the signal is already aborted', async () => {
    const repo = new MemoryRepositories();
    const events: string[] = [];
    const { addMintByUrl } = installRestoreMint(repo, events, {
      [satKeysetId]: 1,
      [usdKeysetId]: 1,
    });
    const plugin = probePlugin(events);
    const controller = new AbortController();
    controller.abort(new Error('user cancelled'));

    const failure = await initializeCocoWithRestore(
      { repo, seedGetter: seed, plugins: [plugin], ...runtime },
      { mints: [{ mintUrl }], signal: controller.signal },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CocoRestoreInitializationError);
    expect((failure as CocoRestoreInitializationError).restoreReports).toEqual([]);
    expect(((failure as Error).cause as Error).name).toBe('AbortError');

    // The Wallet API checks the signal itself, before it adds or trusts the mint.
    const manager = await initializeCoco({ repo, seedGetter: seed, ...runtime });
    managers.push(manager);
    await expect(
      manager.wallet.restoreWithReport(mintUrl, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', report: { mintUrl, keysets: [] } });

    expect(addMintByUrl).not.toHaveBeenCalled();
    expect(await repo.mintRepository.getMintByUrl(mintUrl).catch(() => null)).toBeNull();
    expect(events).toEqual([]);
  });

  it('keeps the partial report and skips plugin lifecycle when cancelled after a keyset commits (memory)', async () => {
    const repo = new MemoryRepositories();
    const events: string[] = [];
    installRestoreMint(repo, events, { [satKeysetId]: 6, [usdKeysetId]: 11 });
    const plugin = probePlugin(events);
    const controller = new AbortController();

    const failure = await initializeCocoWithRestore(
      { repo, seedGetter: seed, plugins: [plugin], ...runtime },
      {
        mints: [{ mintUrl }],
        signal: controller.signal,
        onKeysetProgress: () => controller.abort(new Error('user cancelled')),
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CocoRestoreInitializationError);
    const [report, ...rest] = (failure as CocoRestoreInitializationError).restoreReports;
    expect(rest).toEqual([]);
    expect(report?.mintUrl).toBe(mintUrl);
    expect(report?.keysets).toHaveLength(1);
    const [committed] = report!.keysets;
    expect(committed?.status).toBe('restored');
    const other = committed!.keysetId === satKeysetId ? usdKeysetId : satKeysetId;
    expect(await counterOf(repo, committed!.keysetId)).toBe(
      committed!.keysetId === satKeysetId ? 7 : 12,
    );
    expect(await counterOf(repo, other)).toBeNull();
    expect(plugin.onInit).not.toHaveBeenCalled();
    expect(plugin.onReady).not.toHaveBeenCalled();
    expect(plugin.onDispose).not.toHaveBeenCalled();
  });

  it('reports the keyset committed before cancellation in agreement with reopened SQLite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'restore-initializer-'));
    const path = join(dir, 'wallet.sqlite');
    let database = new Database(path);
    try {
      const repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
      const events: string[] = [];
      installRestoreMint(repo, events, { [satKeysetId]: 6, [usdKeysetId]: 11 });
      const plugin = probePlugin(events);
      const controller = new AbortController();

      const failure = await initializeCocoWithRestore(
        { repo, seedGetter: seed, plugins: [plugin], ...runtime },
        {
          mints: [{ mintUrl }],
          signal: controller.signal,
          onKeysetProgress: () => controller.abort(new Error('user cancelled')),
        },
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CocoRestoreInitializationError);
      expect((failure as CocoRestoreInitializationError).cleanupState).toBe('confirmed');
      const reports = (failure as CocoRestoreInitializationError).restoreReports;
      expect(reports).toHaveLength(1);
      expect(reports[0]!.keysets).toHaveLength(1);
      const [committed] = reports[0]!.keysets;
      expect(committed?.status).toBe('restored');
      expect(plugin.onDispose).not.toHaveBeenCalled();
      database.close();

      database = new Database(path);
      const reopened = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
      await reopened.init();
      const expected = { [satKeysetId]: 7, [usdKeysetId]: 12 };
      for (const { id } of keysets) {
        // Only the reported keyset has a persisted counter, and it matches the restored value.
        expect(await counterOf(reopened, id)).toBe(
          id === committed!.keysetId ? expected[id]! : null,
        );
      }
    } finally {
      database.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
