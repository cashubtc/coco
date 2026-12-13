import { describe, expect, it, mock } from 'bun:test';
import { EventBus } from '../../events/EventBus.ts';
import type { CoreEvents } from '../../events/types.ts';
import { RepositoryTransactionConflictError } from '../../repositories/RepositoryTransactionError.ts';
import type { RepositoryTransactionScope } from '../../repositories/index.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { overrideTransactions } from '../overrideTransactions.ts';
import {
  createMintMetadataRemoteDouble,
  createMintServiceForMetadata,
} from '../fixtures/MintMetadataRefresh.ts';
import { testMintInfo, testMintKeypairs, testMintKeysetId } from '../fixtures/MintMetadata.ts';

const mintUrl = 'https://mint.test';
const keyset = {
  mintUrl,
  id: testMintKeysetId(),
  unit: 'sat',
  keypairs: testMintKeypairs,
  active: true,
  feePpk: 0,
};

async function environment() {
  const repositories = new MemoryRepositories();
  await repositories.mintRepository.addNewMint({
    mintUrl,
    name: 'Test',
    trusted: true,
    mintInfo: testMintInfo,
    createdAt: 1,
    updatedAt: 0,
  });
  await repositories.keysetRepository.addKeyset(keyset);
  const events = new EventBus<CoreEvents>();
  const remote = createMintMetadataRemoteDouble();
  let transactionOpen = false;
  const withTransaction = mock(() => {});
  const controlled = overrideTransactions(
    repositories,
    <T>(work: (scope: RepositoryTransactionScope) => Promise<T>) => {
      withTransaction();
      return repositories.withTransaction(async (scope) => {
        transactionOpen = true;
        try {
          return await work(scope);
        } finally {
          transactionOpen = false;
        }
      });
    },
  );
  const service = createMintServiceForMetadata(controlled, remote, events);
  remote.fetchMintMetadata.mockImplementation(async () => {
    expect(transactionOpen).toBe(false);
    return {
      mintUrl,
      mintInfo: { ...testMintInfo, name: 'Refreshed' },
      keysets: [{ ...keyset, active: false }],
      observedAt: Math.floor(Date.now() / 1000),
    };
  });
  return {
    repositories,
    events,
    remote,
    withTransaction,
    service,
    isTransactionOpen: () => transactionOpen,
  };
}

describe('MintService.refreshAndCommitIfStale', () => {
  it('returns fresh metadata without a fetch, transaction, or events through either entry point', async () => {
    const { repositories, events, remote, withTransaction, service } = await environment();
    const mint = await repositories.mintRepository.getMintByUrl(mintUrl);
    await repositories.mintRepository.updateMint({
      ...mint,
      updatedAt: Math.floor(Date.now() / 1000),
    });
    const published = mock(() => {});
    events.on('mint:updated', published);
    const result = await service.refreshAndCommitIfStale(`${mintUrl}/`);
    expect(result.mint.mintUrl).toBe(mintUrl);
    expect(await service.ensureUpdatedMint(mintUrl)).toEqual(result);
    expect(remote.fetchMintMetadata).not.toHaveBeenCalled();
    expect(withTransaction).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();
  });

  it('commits stale metadata once and publishes the committed snapshot outside the transaction', async () => {
    const { repositories, events, remote, withTransaction, service, isTransactionOpen } =
      await environment();
    const published: string[] = [];
    const stored = Promise.withResolvers<CoreEvents['mint:updated']['mint']>();
    const updated: CoreEvents['mint:updated'][] = [];
    events.on('mint:metadata-refreshed', () => {
      published.push(isTransactionOpen() ? 'uncommitted' : 'refreshed');
      stored.resolve(repositories.mintRepository.getMintByUrl(mintUrl));
    });
    events.on('mint:updated', (metadata) => {
      published.push(isTransactionOpen() ? 'uncommitted' : 'updated');
      updated.push(metadata);
    });
    const result = await service.refreshAndCommitIfStale(`${mintUrl}/`);
    expect(result.mint.mintInfo.name).toBe('Refreshed');
    expect(remote.fetchMintMetadata).toHaveBeenCalledWith(mintUrl, [
      expect.objectContaining(keyset),
    ]);
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(published).toEqual(['refreshed', 'updated']);
    expect((await stored.promise).mintInfo.name).toBe('Refreshed');
    expect(updated[0]!.keysets[0]?.active).toBe(false);
    expect(updated[0]!.mint.trusted).toBe(true);
    await service.ensureUpdatedMint(mintUrl);
    expect(withTransaction).toHaveBeenCalledTimes(1);
  });

  it('does not open a transaction or publish success when fetching fails', async () => {
    const { repositories, events, remote, withTransaction, service } = await environment();
    remote.fetchMintMetadata.mockRejectedValue(new Error('fetch failed'));
    const published = mock(() => {});
    events.on('mint:metadata-refreshed', published);
    events.on('mint:updated', published);
    await expect(service.refreshAndCommitIfStale(mintUrl)).rejects.toThrow('fetch failed');
    expect(withTransaction).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();
    expect((await repositories.mintRepository.getMintByUrl(mintUrl)).updatedAt).toBe(0);
  });

  it('rolls back all metadata and emits no success events when persistence fails', async () => {
    const { repositories, remote, events } = await environment();
    const controlled = overrideTransactions(repositories, (work) =>
      repositories.withTransaction(async (scope) => {
        scope.mintRepository.addOrUpdateMint = async () => {
          throw new Error('write failed');
        };
        return work(scope);
      }),
    );
    const service = createMintServiceForMetadata(controlled, remote, events);
    const published = mock(() => {});
    events.on('mint:metadata-refreshed', published);
    events.on('mint:updated', published);
    await expect(service.refreshAndCommitIfStale(mintUrl)).rejects.toThrow('write failed');
    expect((await repositories.mintRepository.getMintByUrl(mintUrl)).updatedAt).toBe(0);
    expect((await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id))?.active).toBe(
      true,
    );
    expect(published).not.toHaveBeenCalled();
  });

  it('retains a committed refresh and attempts the next event after a listener failure', async () => {
    const { repositories, events, service } = await environment();
    events.on('mint:metadata-refreshed', () => {
      throw new Error('listener failed');
    });
    const updated = mock(() => {});
    events.on('mint:updated', updated);
    const result = await service.refreshAndCommitIfStale(mintUrl);
    expect(result.mint.mintInfo.name).toBe('Refreshed');
    expect((await repositories.mintRepository.getMintByUrl(mintUrl)).updatedAt).toBeGreaterThan(0);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it('creates unknown metadata atomically as untrusted', async () => {
    const { repositories, remote, service } = await environment();
    await repositories.mintRepository.deleteMint(mintUrl);
    const result = await service.refreshAndCommitIfStale(mintUrl);
    expect(result.mint.trusted).toBe(false);
    expect(remote.fetchMintMetadata).toHaveBeenCalledWith(mintUrl, []);
    expect((await repositories.mintRepository.getMintByUrl(mintUrl)).trusted).toBe(false);
  });

  it('retains its independent commit when the caller later rolls back a transaction', async () => {
    const { repositories, service } = await environment();
    await service.refreshAndCommitIfStale(mintUrl);
    await expect(
      repositories.withTransaction(async (scope) => {
        const mint = await scope.mintRepository.getMintByUrl(mintUrl);
        await scope.mintRepository.updateMint({ ...mint, name: 'Caller change' });
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    const persisted = await repositories.mintRepository.getMintByUrl(mintUrl);
    expect(persisted.name).toBe('Test');
    expect(persisted.mintInfo.name).toBe('Refreshed');
    expect((await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id))?.active).toBe(
      false,
    );
  });

  it('retries the same forced observation and preserves a rejection received between attempts', async () => {
    const { repositories, remote, events } = await environment();
    const observedAt = Math.floor(Date.now() / 1000);
    const mint = await repositories.mintRepository.getMintByUrl(mintUrl);
    await repositories.mintRepository.updateMint({ ...mint, updatedAt: observedAt });
    const first = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    let attempts = 0;
    const controlled = overrideTransactions(repositories, async (work) => {
      if (++attempts === 2) {
        first.resolve();
        await retry.promise;
      }
      return repositories.withTransaction(async (scope) => {
        const result = await work(scope);
        if (attempts === 1) throw new RepositoryTransactionConflictError('retry');
        return result;
      });
    });
    const service = createMintServiceForMetadata(controlled, remote, events);
    const refreshed = mock(() => {});
    events.on('mint:metadata-refreshed', refreshed);
    remote.fetchMintMetadata.mockResolvedValue({
      mintUrl,
      mintInfo: testMintInfo,
      keysets: [{ ...keyset, active: false }],
      observedAt,
    });
    service.markMetadataStale(mintUrl);
    const pending = service.refreshAndCommitIfStale(mintUrl);
    await first.promise;
    service.markMetadataStale(mintUrl);
    retry.resolve();
    expect((await pending).keysets[0]?.active).toBe(false);
    expect(attempts).toBe(2);
    expect(remote.fetchMintMetadata).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveBeenCalledTimes(1);
    await service.refreshAndCommitIfStale(mintUrl);
    expect(remote.fetchMintMetadata).toHaveBeenCalledTimes(2);
    expect(refreshed).toHaveBeenCalledTimes(2);
  });

  it('keeps stale invalidation tokens unique so an older forced refresh cannot clear a newer rejection', async () => {
    const { remote, service } = await environment();
    const observedAt = Math.floor(Date.now() / 1000);
    const resolvers: Array<() => void> = [];
    let bothStarted!: () => void;
    const waitForBoth = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    let callCount = 0;
    remote.fetchMintMetadata.mockImplementation(() => {
      callCount += 1;
      const call = callCount;
      if (call <= 2) {
        return new Promise((resolve) => {
          resolvers.push(() =>
            resolve({
              mintUrl,
              mintInfo: { ...testMintInfo, name: `Refresh-${call}` },
              keysets: [{ ...keyset, active: true }],
              observedAt,
            }),
          );
          if (resolvers.length === 2) bothStarted();
        });
      }
      return Promise.resolve({
        mintUrl,
        mintInfo: { ...testMintInfo, name: 'AfterSecondRejection' },
        keysets: [{ ...keyset, active: false }],
        observedAt,
      });
    });

    // Two concurrent forced refreshes both start under the first invalidation.
    service.markMetadataStale(mintUrl);
    const first = service.refreshAndCommitIfStale(mintUrl);
    const second = service.refreshAndCommitIfStale(mintUrl);
    await waitForBoth;
    expect(resolvers).toHaveLength(2);

    // First refresh finishes and clears the first invalidation.
    resolvers[0]!();
    await first;

    // A second keyset rejection arrives before the slower first-wave refresh finishes.
    service.markMetadataStale(mintUrl);
    resolvers[1]!();
    await second;

    // The slower refresh must not clear the second invalidation: the next read must still fetch.
    const latest = await service.refreshAndCommitIfStale(mintUrl);
    expect(callCount).toBe(3);
    expect(latest.mint.mintInfo.name).toBe('AfterSecondRejection');
    expect(latest.keysets[0]?.active).toBe(false);
  });

  it('prevents an older superseded forced refresh from overwriting newer equal-second metadata', async () => {
    const { repositories, remote, service } = await environment();
    const observedAt = Math.floor(Date.now() / 1000);
    let resolveOlder!: () => void;
    let olderStarted!: () => void;
    const waitForOlder = new Promise<void>((resolve) => {
      olderStarted = resolve;
    });
    let callCount = 0;
    remote.fetchMintMetadata.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((resolve) => {
          resolveOlder = () =>
            resolve({
              mintUrl,
              mintInfo: { ...testMintInfo, name: 'OlderPreRotation' },
              keysets: [{ ...keyset, active: true }],
              observedAt,
            });
          olderStarted();
        });
      }
      return Promise.resolve({
        mintUrl,
        mintInfo: { ...testMintInfo, name: 'NewerPostRotation' },
        keysets: [{ ...keyset, active: false }],
        observedAt,
      });
    });

    // Older forced refresh starts first and stalls on the network.
    service.markMetadataStale(mintUrl);
    const older = service.refreshAndCommitIfStale(mintUrl);
    await waitForOlder;

    // Newer forced refresh finishes in the same second and commits the keyset retirement.
    service.markMetadataStale(mintUrl);
    const newer = await service.refreshAndCommitIfStale(mintUrl);
    expect(newer.keysets[0]?.active).toBe(false);

    // Delayed older response finishes afterwards: it must not force-overwrite the newer commit.
    resolveOlder();
    const olderResult = await older;
    expect(olderResult.mint.mintInfo.name).toBe('NewerPostRotation');
    expect(olderResult.keysets[0]?.active).toBe(false);
    expect((await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id))?.active).toBe(
      false,
    );
  });
});
