import { Amount, deriveKeysetId, type MintKeys } from '@cashu/cashu-ts';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { v3Id, v3Keys } from '../../../adapter-tests/src/fixtures/v3.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import { MintAdapter } from '../../infra/MintAdapter.ts';
import { MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import { EventBus } from '../../events/EventBus.ts';
import type { CoreEvents } from '../../events/types.ts';
import { MintService } from '../../services/MintService.ts';
import { SeedService } from '../../services/SeedService.ts';
import { WalletService } from '../../services/WalletService.ts';
import {
  createMintMetadataRefreshDependencies,
  createMintServiceForMetadata,
} from '../fixtures/MintMetadataRefresh.ts';
import { StoredMintQueries } from '../../mints/MintMetadata.ts';
import { KeysetVerificationError, ProofValidationError } from '../../models/Error.ts';
import type { Repositories } from '../../repositories/index.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { overrideTransactions } from '../overrideTransactions.ts';
import {
  expiringKeysetVector,
  testMintInfo,
  testMintKeypairs,
  testMintKeysetId,
} from '../fixtures/MintMetadata.ts';

const mintUrl = 'https://mint.test';
const original = {
  mintUrl,
  name: 'Test Mint',
  trusted: true,
  mintInfo: testMintInfo,
  createdAt: 1,
  updatedAt: 10,
};
const keyset = {
  mintUrl,
  id: testMintKeysetId(),
  unit: 'sat',
  keypairs: testMintKeypairs,
  active: true,
  feePpk: 0,
};
const observation = {
  mintUrl,
  mintInfo: { ...testMintInfo, name: 'Refreshed' },
  keysets: [{ ...keyset, active: false }],
  observedAt: 20,
};

describe.each(['memory', 'sqlite'] as const)(
  'Mint metadata queries and transactions (%s)',
  (adapter) => {
    let repositories: Repositories;
    let database: Database | undefined;

    beforeEach(async () => {
      if (adapter === 'sqlite') {
        database = new Database(':memory:');
        repositories = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
      } else {
        repositories = new MemoryRepositories();
      }
      await repositories.init();
    });

    afterEach(() => database?.close());

    it('isolates malformed numeric metadata without retiring a previously verified keyset', async () => {
      await repositories.mintRepository.addNewMint(original);
      await repositories.keysetRepository.addKeyset(keyset);
      const current = testMintKeysetId('sat', { input_fee_ppk: 100 });
      const provider = new MintRequestProvider();
      provider.getRequestFn =
        () =>
        async <T>({ endpoint }: { endpoint: string }): Promise<T> => {
          if (endpoint.endsWith('/info')) return testMintInfo as T;
          if (endpoint.endsWith('/keysets'))
            return {
              keysets: [
                { id: keyset.id, unit: 'sat', active: false, input_fee_ppk: -1 },
                { id: v3Id, unit: 'sat', active: true, final_expiry: 'not-a-number' },
                { id: current, unit: 'sat', active: true, input_fee_ppk: '100' },
              ],
            } as T;
          expect(endpoint).toBe(`${mintUrl}/v1/keys/${current}`);
          return { keysets: [{ id: current, unit: 'sat', keys: testMintKeypairs }] } as T;
        };
      const observed = await new MintAdapter(provider).fetchMintMetadata(
        mintUrl,
        await repositories.keysetRepository.getKeysetsByMintUrl(mintUrl),
      );
      expect(observed.advertisedKeysetIds).toEqual([keyset.id, current]);
      expect(observed.keysets.map(({ id }) => id)).toEqual([current]);
      const runner = new RepositoryCoreTransactionRunner(repositories);
      const { metadata } = await runner.run((tx) => tx.mintMetadata.applyObservation(observed));
      expect(metadata.keysets.find(({ id }) => id === keyset.id)).toMatchObject({
        active: true,
        feePpk: 0,
      });
      expect(metadata.keysets.find(({ id }) => id === current)).toMatchObject({
        active: true,
        feePpk: 100,
      });
    });

    it('checks individual key responses and isolates bad advertisements during refresh', async () => {
      const badSecp = { 1: '02' + '00'.repeat(32) };
      const badG2 = { 1: 'c0' + '00'.repeat(95) };
      const invalid = [
        { id: deriveKeysetId(badSecp), keys: badSecp },
        { id: deriveKeysetId(badG2, { versionByte: 2 }), keys: badG2 },
        { id: '03' + v3Id.slice(2), keys: testMintKeypairs },
        { id: 'ff' + v3Id.slice(2), keys: testMintKeypairs },
      ];
      const entries: MintKeys[] = [
        { id: keyset.id, keys: testMintKeypairs },
        v3Keys,
        ...invalid,
      ].map((entry) => ({ ...entry, unit: 'sat' }));
      const requested: string[] = [];
      const provider = new MintRequestProvider();
      provider.getRequestFn =
        () =>
        async <T>({ endpoint }: { endpoint: string }): Promise<T> => {
          if (endpoint.endsWith('/info')) return testMintInfo as T;
          if (endpoint.endsWith('/keysets'))
            return {
              keysets: entries.map(({ id, unit }) => ({ id, unit, active: true })),
            } as T;
          const id = endpoint.split('/').at(-1)!;
          requested.push(id);
          return { keysets: entries.filter((entry) => entry.id === id) } as T;
        };
      const remote = new MintAdapter(provider);
      const metadata = { id: v3Id, unit: 'sat', active: true };
      await expect(
        remote.fetchKeysForId(mintUrl, { ...metadata, final_expiry: 1 }),
      ).resolves.toEqual(v3Keys.keys);
      for (const change of [{ input_fee_ppk: 1 }, { unit: 'usd' }, ...invalid]) {
        await expect(
          remote.fetchKeysForId(mintUrl, { ...metadata, ...change }),
        ).rejects.toBeInstanceOf(KeysetVerificationError);
      }

      // The pre-existing invalid point still derives its ID, so ID-only reuse would accept it.
      const badId = invalid[0]!.id;
      await repositories.keysetRepository.addKeyset({ ...keyset, id: badId, keypairs: badSecp });
      requested.length = 0;
      const result = await remote.fetchMintMetadata(
        mintUrl,
        await repositories.keysetRepository.getKeysetsByMintUrl(mintUrl),
      );
      expect(requested.sort()).toEqual([keyset.id, badId].sort());
      expect(result.keysets.map(({ id }) => id)).toEqual([keyset.id]);
      expect(result.advertisedKeysetIds).toContain(badId);
      expect(result.advertisedKeysetIds).not.toContain(v3Id);
    });

    it('keeps stored v3 keys out of committed and superseded public snapshots', async () => {
      await repositories.mintRepository.addNewMint(original);
      await repositories.keysetRepository.addKeyset({ ...keyset, id: v3Id, keypairs: v3Keys.keys });
      const queries = new StoredMintQueries(
        repositories.mintRepository,
        repositories.keysetRepository,
      );
      expect((await queries.getMetadata(mintUrl))?.keysets).toEqual([]);
      const runner = new RepositoryCoreTransactionRunner(repositories);
      for (const applied of [true, false]) {
        const result = await runner.run((tx) => tx.mintMetadata.applyObservation(observation));
        expect(result.applied).toBe(applied);
        expect(result.metadata.keysets.map(({ id }) => id)).toEqual([keyset.id]);
      }
      expect((await repositories.keysetRepository.getKeysetById(mintUrl, v3Id))?.active).toBe(true);
    });

    it('distinguishes verified retirement from ineligible and unverifiable output keys', async () => {
      const runner = new RepositoryCoreTransactionRunner(repositories);
      const stored = { ...keyset, id: v3Id, keypairs: v3Keys.keys };
      await repositories.keysetRepository.addKeyset(stored);
      const check = (allowV3: boolean) =>
        runner.run((tx) => tx.outputs.assertActiveKeys(mintUrl, 'sat', v3Keys, { allowV3 }));
      const inactive = (allowV3: boolean) =>
        runner.run((tx) =>
          tx.mintMetadata.findInactiveKeysets(mintUrl, 'sat', [v3Id], { allowV3 }),
        );
      await check(true);
      await expect(check(false)).rejects.toBeInstanceOf(ProofValidationError);
      expect(await inactive(true)).toEqual([]);
      await repositories.keysetRepository.updateKeyset({ ...stored, active: false });
      expect(await inactive(true)).toEqual([v3Id]);
      await expect(inactive(false)).rejects.toBeInstanceOf(ProofValidationError);
      await repositories.keysetRepository.updateKeyset({ ...stored, active: false, feePpk: 10 });
      await expect(inactive(true)).rejects.toBeInstanceOf(ProofValidationError);
      await repositories.keysetRepository.updateKeyset({ ...stored, feePpk: 10 });
      await expect(check(true)).rejects.toBeInstanceOf(ProofValidationError);
    });

    it('never allocates, prices or retires a plan on an invalid point with a matching ID', async () => {
      const runner = new RepositoryCoreTransactionRunner(repositories);
      const keys = { 1: 'c0' + '00'.repeat(95) };
      const id = deriveKeysetId(keys, { versionByte: 2 });
      const stored = { ...keyset, id, keypairs: keys };
      await repositories.keysetRepository.addKeyset(stored);
      const { unit } = keyset;
      const policy = { allowV3: true };
      const activeKeys = { id, keys, unit };
      const input = {
        mintUrl,
        unit,
        activeKeys,
        policy,
        seed: new Uint8Array(64),
        amount: Amount.from(1),
      };
      await expect(
        runner.run((tx) => tx.outputs.assertActiveKeys(mintUrl, unit, activeKeys, policy)),
      ).rejects.toBeInstanceOf(ProofValidationError);
      await expect(runner.run((tx) => tx.outputs.includeInputFees(input))).rejects.toBeInstanceOf(
        ProofValidationError,
      );
      await expect(runner.run((tx) => tx.outputs.allocateBlank(input))).rejects.toBeInstanceOf(
        ProofValidationError,
      );
      await expect(
        runner.run((tx) =>
          tx.outputs.allocate({
            ...input,
            keepAmount: input.amount,
            sendAmount: Amount.zero(),
          }),
        ),
      ).rejects.toBeInstanceOf(ProofValidationError);
      expect(await repositories.counterRepository.getCounter(mintUrl, id)).toBeNull();
      await repositories.keysetRepository.updateKeyset({ ...stored, active: false });
      await expect(
        runner.run((tx) => tx.mintMetadata.findInactiveKeysets(mintUrl, unit, [id], policy)),
      ).rejects.toBeInstanceOf(ProofValidationError);
    });

    for (const failWrite of [false, true]) {
      it(`backfills verified keys through stale refresh (persistence failure: ${failWrite})`, async () => {
        await repositories.mintRepository.addNewMint(original);
        await repositories.keysetRepository.updateKeyset(keyset);
        let transactionOpen = false;
        const controlled = overrideTransactions(repositories, (work) =>
          repositories.withTransaction(async (scope) => {
            transactionOpen = true;
            if (failWrite) {
              scope.mintRepository.addOrUpdateMint = async () => {
                expect(
                  (await scope.keysetRepository.getKeysetById(mintUrl, keyset.id))?.keypairs,
                ).toEqual(testMintKeypairs);
                throw new Error('metadata write failed');
              };
            }
            try {
              return await work(scope);
            } finally {
              transactionOpen = false;
            }
          }),
        );
        const requests: string[] = [];
        const provider = new MintRequestProvider();
        provider.getRequestFn =
          () =>
          async <T>({ endpoint }: { endpoint: string }): Promise<T> => {
            expect(transactionOpen).toBe(false);
            requests.push(endpoint);
            if (endpoint.endsWith('/v1/info')) return testMintInfo as T;
            if (endpoint.endsWith('/v1/keysets')) {
              return { keysets: [{ id: keyset.id, unit: 'sat', active: true }] } as T;
            }
            if (endpoint.endsWith(`/v1/keys/${keyset.id}`)) {
              return { keysets: [{ id: keyset.id, unit: 'sat', keys: testMintKeypairs }] } as T;
            }
            throw new Error(`Unexpected endpoint: ${endpoint}`);
          };
        const adapter = new MintAdapter(provider);
        const events = new EventBus<CoreEvents>();
        const published: unknown[] = [];
        const recordEvent = async () => {
          published.push({
            transactionOpen,
            keypairs: (await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id))
              ?.keypairs,
          });
        };
        events.on('mint:metadata-refreshed', recordEvent);
        events.on('mint:updated', recordEvent);
        const service = createMintServiceForMetadata(
          controlled,
          {
            fetchMintMetadata: adapter.fetchMintMetadata.bind(adapter),
          },
          events,
        );
        if (failWrite) {
          await expect(service.refreshAndCommitIfStale(mintUrl)).rejects.toThrow(
            'metadata write failed',
          );
          expect(
            (await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id))?.keypairs,
          ).toEqual({});
          expect(await repositories.mintRepository.getMintByUrl(mintUrl)).toEqual(original);
          expect(published).toEqual([]);
        } else {
          const result = await service.refreshAndCommitIfStale(mintUrl);
          expect(result.keysets[0]?.keypairs).toEqual(testMintKeypairs);
          expect(
            (await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id))?.keypairs,
          ).toEqual(testMintKeypairs);
          expect(published).toEqual([
            { transactionOpen: false, keypairs: testMintKeypairs },
            { transactionOpen: false, keypairs: testMintKeypairs },
          ]);
          await service.refreshAndCommitIfStale(mintUrl);
          expect(requests).toHaveLength(3);
          await repositories.mintRepository.updateMint({ ...result.mint, updatedAt: 0 });
          expect((await service.refreshAndCommitIfStale(mintUrl)).keysets[0]?.keypairs).toEqual(
            testMintKeypairs,
          );
          expect(requests.filter((endpoint) => endpoint.includes('/v1/keys/'))).toHaveLength(1);
        }
      });
    }

    it('rejects refreshed keys that conflict with populated stored keys without publishing events', async () => {
      await repositories.mintRepository.addNewMint(original);
      await repositories.keysetRepository.addKeyset({
        ...keyset,
        keypairs: { ...testMintKeypairs, '1': testMintKeypairs['2'] },
      });
      const stored = await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id);
      const requests: string[] = [];
      const provider = new MintRequestProvider();
      provider.getRequestFn =
        () =>
        async <T>({ endpoint }: { endpoint: string }): Promise<T> => {
          requests.push(endpoint);
          if (endpoint.endsWith('/v1/info')) return observation.mintInfo as T;
          if (endpoint.endsWith('/v1/keysets')) {
            return { keysets: [{ id: keyset.id, unit: 'sat', active: false }] } as T;
          }
          if (endpoint.endsWith(`/v1/keys/${keyset.id}`)) {
            return { keysets: [{ id: keyset.id, unit: 'sat', keys: testMintKeypairs }] } as T;
          }
          throw new Error(`Unexpected endpoint: ${endpoint}`);
        };
      const mintAdapter = new MintAdapter(provider);
      const events = new EventBus<CoreEvents>();
      const published: string[] = [];
      events.on('mint:metadata-refreshed', () => {
        published.push('mint:metadata-refreshed');
      });
      events.on('mint:updated', () => {
        published.push('mint:updated');
      });
      const service = createMintServiceForMetadata(
        repositories,
        { fetchMintMetadata: mintAdapter.fetchMintMetadata.bind(mintAdapter) },
        events,
      );

      await expect(service.refreshAndCommitIfStale(mintUrl)).rejects.toMatchObject({
        name: 'KeysetKeysConflictError',
        mintUrl,
        keysetId: keyset.id,
      });
      expect(requests).toContain(`${mintUrl}/v1/keys/${keyset.id}`);
      expect(await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id)).toEqual(stored);
      expect(await repositories.mintRepository.getMintByUrl(mintUrl)).toEqual(original);
      expect(published).toEqual([]);
    });

    for (const refresh of ['stale', 'forced'] as const) {
      for (const stored of [false, true]) {
        it(`keeps an expiring V2 keyset usable when rebuilding a Wallet from stored metadata (${refresh} refresh, stored: ${stored})`, async () => {
          const { id, keypairs, feePpk, finalExpiry } = expiringKeysetVector;
          if (stored) {
            await repositories.mintRepository.addNewMint({ ...original });
            await repositories.keysetRepository.addKeyset({ ...keyset, id, keypairs, feePpk });
          }
          const provider = new MintRequestProvider();
          provider.getRequestFn =
            () =>
            async <T>({ endpoint }: { endpoint: string }): Promise<T> => {
              if (endpoint.endsWith('/v1/info')) return testMintInfo as T;
              if (endpoint.endsWith('/v1/keysets')) {
                return {
                  keysets: [
                    {
                      id,
                      unit: 'sat',
                      active: true,
                      input_fee_ppk: feePpk,
                      final_expiry: finalExpiry,
                    },
                  ],
                } as T;
              }
              if (endpoint.endsWith(`/v1/keys/${id}`)) {
                return { keysets: [{ id, unit: 'sat', keys: keypairs }] } as T;
              }
              throw new Error(`Unexpected endpoint: ${endpoint}`);
            };
          const adapter = new MintAdapter(provider);
          const service = new MintService(
            repositories.mintRepository,
            repositories.keysetRepository,
            adapter,
            createMintMetadataRefreshDependencies(repositories),
          );
          if (refresh === 'stale') await service.refreshAndCommitIfStale(mintUrl);
          else await service.updateMintData(mintUrl);

          // A new service must be able to use committed keys without fetching them again.
          provider.getRequestFn = () => async () => {
            throw new Error('Unexpected request while rebuilding from stored metadata');
          };
          const storedService = new MintService(
            repositories.mintRepository,
            repositories.keysetRepository,
            new MintAdapter(provider),
            createMintMetadataRefreshDependencies(repositories),
          );
          const wallets = new WalletService(
            storedService,
            new SeedService(async () => new Uint8Array(64).fill(1)),
            provider,
          );
          const result = await wallets.getWalletWithActiveKeysetId(mintUrl, 'sat');
          expect(result.keysetId).toBe(id);
          expect(result.keyset.final_expiry).toBe(finalExpiry);
          expect(result.keyset.input_fee_ppk).toBe(feePpk);
          expect(result.keys.keys).toEqual(keypairs);
        });
      }
    }

    it('refreshes the next wallet when a rejection overtakes an in-flight metadata fetch', async () => {
      await repositories.mintRepository.addNewMint(original);
      await repositories.keysetRepository.addKeyset(keyset);
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let fetches = 0;
      const provider = new MintRequestProvider();
      provider.getRequestFn =
        () =>
        async <T>({ endpoint }: { endpoint: string }): Promise<T> => {
          if (endpoint.endsWith('/v1/info')) return testMintInfo as T;
          if (endpoint.endsWith('/v1/keysets')) {
            const active = ++fetches === 1;
            if (active) {
              started.resolve();
              await resume.promise;
            }
            return { keysets: [{ id: keyset.id, unit: 'sat', active }] } as T;
          }
          throw new Error(`Unexpected endpoint: ${endpoint}`);
        };
      const service = new MintService(
        repositories.mintRepository,
        repositories.keysetRepository,
        new MintAdapter(provider),
        createMintMetadataRefreshDependencies(repositories),
      );
      const wallets = new WalletService(
        service,
        new SeedService(async () => new Uint8Array(64).fill(1)),
        provider,
      );

      const pending = wallets.getWallet(mintUrl, 'sat');
      await started.promise;
      service.markMetadataStale(mintUrl);
      resume.resolve();
      expect((await pending).keyChain.getKeyset(keyset.id).isActive).toBe(true);
      const refreshed = await wallets.getWallet(mintUrl, 'sat');
      expect(fetches).toBe(2);
      expect(refreshed.keyChain.getKeyset(keyset.id).isActive).toBe(false);
      expect(await wallets.getWallet(mintUrl, 'sat')).toBe(refreshed);
    });

    it('does not repopulate the wallet cache from a read overtaken by a committed refresh', async () => {
      const now = Math.floor(Date.now() / 1000);
      await repositories.mintRepository.addNewMint({ ...original, updatedAt: now });
      await repositories.keysetRepository.addKeyset(keyset);
      const provider = new MintRequestProvider();
      provider.getRequestFn =
        () =>
        async <T>({ endpoint }: { endpoint: string }): Promise<T> => {
          if (endpoint.endsWith('/v1/info')) return testMintInfo as T;
          if (endpoint.endsWith('/v1/keysets')) {
            return {
              keysets: [{ id: keyset.id, unit: keyset.unit, active: false, input_fee_ppk: 0 }],
            } as T;
          }
          throw new Error(`Unexpected endpoint: ${endpoint}`);
        };
      const captured = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let delayFirstRead = true;
      const queries = new StoredMintQueries(repositories.mintRepository, {
        async getKeysetsByMintUrl(url) {
          const snapshot = await repositories.keysetRepository.getKeysetsByMintUrl(url);
          if (delayFirstRead) {
            delayFirstRead = false;
            captured.resolve();
            await resume.promise;
          }
          return snapshot;
        },
      });
      const service = new MintService(
        repositories.mintRepository,
        repositories.keysetRepository,
        new MintAdapter(provider),
        { queries, transactionRunner: new RepositoryCoreTransactionRunner(repositories) },
      );
      const wallets = new WalletService(
        service,
        new SeedService(async () => new Uint8Array(64).fill(1)),
        provider,
      );
      const older = wallets.getWallet(mintUrl, 'sat');
      await captured.promise;
      service.markMetadataStale(mintUrl);
      const newer = await wallets.getWallet(mintUrl, 'sat');
      expect(newer.keyChain.getKeyset(keyset.id).isActive).toBe(false);
      resume.resolve();
      await older;
      expect(await wallets.getWallet(mintUrl, 'sat')).toBe(newer);
    });

    it('returns missing or stale stored metadata without opening a transaction or refreshing it', async () => {
      const queries = new StoredMintQueries(
        repositories.mintRepository,
        repositories.keysetRepository,
      );
      expect(await queries.getMetadata(mintUrl)).toBeNull();
      expect(await repositories.mintRepository.getAllMints()).toEqual([]);
      await repositories.mintRepository.addNewMint(original);
      await repositories.keysetRepository.addKeyset(keyset);
      const result = await queries.getMetadata(`${mintUrl}/`);
      expect(result?.mint.updatedAt).toBe(10);
      expect(result?.keysets[0]?.active).toBe(true);
    });

    it('preserves current trust when applying metadata fetched before a trust change', async () => {
      await repositories.mintRepository.addNewMint({ ...original, trusted: false });
      await repositories.keysetRepository.addKeyset(keyset);
      const transactionRunner = new RepositoryCoreTransactionRunner(repositories);
      const result = await transactionRunner.run((tx) =>
        tx.mintMetadata.applyObservation(observation),
      );
      expect(result.applied).toBe(true);
      expect(result.metadata.mint.trusted).toBe(false);
      expect(result.metadata.mint.mintInfo.name).toBe('Refreshed');
      expect(result.metadata.keysets[0]?.active).toBe(false);
    });

    it('retires omitted keysets while retaining historical keys across reloads', async () => {
      await repositories.mintRepository.addNewMint(original);
      await repositories.keysetRepository.addKeyset(keyset);
      const runner = new RepositoryCoreTransactionRunner(repositories);
      await runner.run((tx) => tx.mintMetadata.applyObservation({ ...observation, keysets: [] }));
      const queries = new StoredMintQueries(
        repositories.mintRepository,
        repositories.keysetRepository,
      );
      const stored = await queries.getMetadata(mintUrl);
      expect(stored?.keysets[0]).toMatchObject({
        active: false,
        keypairs: testMintKeypairs,
      });
      expect(
        await runner.run((tx) =>
          tx.mintMetadata.findInactiveKeysets(mintUrl, 'sat', [keyset.id], { allowV3: true }),
        ),
      ).toEqual([keyset.id]);
      await runner.run((tx) =>
        tx.mintMetadata.applyObservation({ ...observation, observedAt: 22, keysets: [keyset] }),
      );
      expect((await queries.getMetadata(mintUrl))?.keysets[0]?.active).toBe(true);
    });

    it('ignores observations older than the committed mint snapshot', async () => {
      await repositories.mintRepository.addNewMint({ ...original, updatedAt: 30 });
      await repositories.keysetRepository.addKeyset(keyset);
      const transactionRunner = new RepositoryCoreTransactionRunner(repositories);
      const result = await transactionRunner.run((tx) =>
        tx.mintMetadata.applyObservation(observation),
      );
      expect(result.applied).toBe(false);
      expect(result.metadata.mint.updatedAt).toBe(30);
      expect(result.metadata.mint.mintInfo).toEqual(testMintInfo);
      expect(result.metadata.keysets[0]?.active).toBe(true);
      expect((await repositories.mintRepository.getMintByUrl(mintUrl)).updatedAt).toBe(30);
    });

    it('keeps the first committed snapshot when observations have equal timestamps', async () => {
      await repositories.mintRepository.addNewMint(original);
      await repositories.keysetRepository.addKeyset(keyset);
      const transactionRunner = new RepositoryCoreTransactionRunner(repositories);
      const committed = await transactionRunner.run((tx) =>
        tx.mintMetadata.applyObservation(observation),
      );
      const result = await transactionRunner.run((tx) =>
        tx.mintMetadata.applyObservation({
          ...observation,
          mintInfo: testMintInfo,
          keysets: [keyset],
        }),
      );
      expect(committed.applied).toBe(true);
      expect(result.applied).toBe(false);
      expect(result.metadata).toEqual(committed.metadata);
      expect((await repositories.mintRepository.getMintByUrl(mintUrl)).mintInfo.name).toBe(
        'Refreshed',
      );
      expect((await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id))?.active).toBe(
        false,
      );
    });

    it('rolls back keyset refreshes if the mint snapshot cannot be persisted', async () => {
      await repositories.mintRepository.addNewMint(original);
      await repositories.keysetRepository.addKeyset(keyset);
      const controlled = overrideTransactions(repositories, (fn) =>
        repositories.withTransaction((scope) => {
          scope.mintRepository.addOrUpdateMint = async () => {
            throw new Error('metadata write failed');
          };
          return fn(scope);
        }),
      );
      const transactionRunner = new RepositoryCoreTransactionRunner(controlled);
      await expect(
        transactionRunner.run((tx) => tx.mintMetadata.applyObservation(observation)),
      ).rejects.toThrow('metadata write failed');
      expect((await repositories.mintRepository.getMintByUrl(mintUrl)).updatedAt).toBe(10);
      expect((await repositories.keysetRepository.getKeysetById(mintUrl, keyset.id))?.active).toBe(
        true,
      );
    });
  },
);
