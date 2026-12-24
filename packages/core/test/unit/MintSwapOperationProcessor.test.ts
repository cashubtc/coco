import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { EventBus } from '../../events/EventBus.ts';
import type { CoreEvents } from '../../events/types.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { MintSwapOperationProcessor } from '../../services/watchers/MintSwapOperationProcessor.ts';
import { mintSwapFixtures } from '../fixtures/MintSwap.ts';
import { mintSwapFixture } from '../../../adapter-tests/src/internal/mintSwap/fixture.ts';
import { beginMeltExecution } from '../../operations/melt/MeltTransitions.ts';
import {
  beginMintSwapSource,
  deferMintSwap,
} from '../../operations/mintSwap/MintSwapTransitions.ts';
import { deferred } from '../fixtures/MintSwapRuntime.ts';

describe('Mint Swap automatic recovery', () => {
  const processors: MintSwapOperationProcessor[] = [];
  afterEach(async () => {
    await Promise.all(processors.splice(0).map((processor) => processor.stop()));
    mock.restore();
  });
  function processor(...args: ConstructorParameters<typeof MintSwapOperationProcessor>) {
    const value = new MintSwapOperationProcessor(...args);
    processors.push(value);
    return value;
  }

  it('registers future-deadline parents without touching retry evidence', async () => {
    const fixture = await mintSwapFixture(new MemoryRepositories());
    await fixture.create();
    await fixture.prepare();
    await fixture.runner.run((tx) =>
      tx.perform(beginMintSwapSource, { ...fixture.preparation, now: 1001 }),
    );
    await fixture.runner.run((tx) =>
      tx.perform(deferMintSwap, {
        id: 'swap',
        now: 1002,
        random: 0.5,
        retryAfter: Date.now() + 1_000_000,
        error: { category: 'transient', code: 'remote_unavailable' },
      }),
    );
    const before = await fixture.repositories.mintSwap.operationRepository.getById('swap');
    const mint = { registerInterest: mock(() => {}), removeInterest: mock(async () => {}) };
    const melt = { registerInterest: mock(() => {}), removeInterest: mock(async () => {}) };
    const service = { reconcileInBackground: mock(async () => {}) };
    const runtime = processor(
      service,
      fixture.repositories.mintSwap.operationRepository,
      fixture.events,
      undefined,
      {},
      {
        mint,
        melt,
        source: fixture.repositories.meltOperationRepository,
        destination: fixture.repositories.mintOperationRepository,
      },
    );
    await runtime.start();
    expect(mint.registerInterest).toHaveBeenCalledWith({
      ...before!.destinationQuote,
      owner: { kind: 'mint-swap', id: 'swap', recovery: true },
    });
    expect(melt.registerInterest).toHaveBeenCalledTimes(1);
    expect(service.reconcileInBackground).not.toHaveBeenCalled();
    expect(await fixture.repositories.mintSwap.operationRepository.getById('swap')).toEqual(before);
    await runtime.stop();
    expect(mint.removeInterest).toHaveBeenCalledTimes(1);
    expect(melt.removeInterest).toHaveBeenCalledTimes(1);
  });

  it('releases partially declared ownership after a registrar rejects declaration', async () => {
    const repo = new MemoryRepositories();
    const parent = mintSwapFixtures().prepared;
    await repo.mintSwap.operationRepository.create(parent);
    const mint = {
      registerInterest: mock(() => {
        throw new Error('declaration rejected');
      }),
      removeInterest: mock(async () => {}),
    };
    const runtime = processor(
      { reconcileInBackground: mock(async () => {}) },
      repo.mintSwap.operationRepository,
      new EventBus<CoreEvents>(),
      undefined,
      {},
      { mint },
    );
    await runtime.start();
    await runtime.stop();
    expect(mint.removeInterest).toHaveBeenCalledWith({
      kind: 'mint-swap',
      id: parent.id,
      recovery: false,
    });
  });

  it('drains watcher cleanup on stop without delaying progression', async () => {
    const repo = new MemoryRepositories();
    await repo.mintSwap.operationRepository.create(mintSwapFixtures().prepared);
    const entered = deferred();
    const release = deferred();
    const mint = {
      registerInterest: mock(() => {}),
      removeInterest: mock(async () => {
        entered.resolve();
        await release.promise;
      }),
    };
    const service = { reconcileInBackground: mock(async () => {}) };
    const runtime = processor(
      service,
      repo.mintSwap.operationRepository,
      new EventBus<CoreEvents>(),
      undefined,
      {},
      { mint },
    );
    await runtime.start();
    expect(service.reconcileInBackground).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = runtime.stop().then(() => {
      stopped = true;
    });
    await entered.promise;
    expect(stopped).toBe(false);
    release.resolve();
    await stopping;
    expect(mint.removeInterest).toHaveBeenCalledTimes(1);
  });

  it('visits the complete eligible snapshot past a failing first batch', async () => {
    const repo = new MemoryRepositories();
    for (let index = 0; index < 60; index++) {
      await repo.mintSwap.operationRepository.create(
        mintSwapFixtures(`swap-${String(index).padStart(2, '0')}`).preparing,
      );
    }
    const visited: string[] = [];
    const runtime = processor(
      {
        reconcileInBackground: async (id) => {
          visited.push(id);
          if (visited.length <= 25) throw new Error('one row unavailable');
        },
      },
      repo.mintSwap.operationRepository,
      new EventBus<CoreEvents>(),
    );
    await runtime.start();
    expect(visited).toHaveLength(60);
    expect(visited.at(-1)).toBe('swap-59');
  });

  it('adopts a prepared parent whose child advanced with every event lost', async () => {
    const fixture = await mintSwapFixture(new MemoryRepositories());
    await fixture.create();
    await fixture.prepare();
    // An ordinary child command has advanced while the parent is still prepared.
    await fixture.runner.run((tx) =>
      tx.perform(beginMeltExecution, { operationId: 'source-child', now: 1001 }),
    );
    await fixture.saveSource('PAID');
    await fixture.saveDestination('ISSUED');
    fixture.setTime(2000);
    const runtime = processor(
      fixture.service(),
      fixture.repositories.mintSwap.operationRepository,
      new EventBus<CoreEvents>(),
    );
    await runtime.start();
    expect((await fixture.repositories.mintSwap.operationRepository.getById('swap'))?.state).toBe(
      'completed',
    );
    expect(fixture.requests).toEqual(['recover-mint']);
  });

  it('rechecks future Retry-After under the parent lock for stale scan candidates', async () => {
    const fixture = await mintSwapFixture(new MemoryRepositories());
    await fixture.create();
    await fixture.prepare();
    const stale = await fixture.repositories.mintSwap.operationRepository.listActive();
    await fixture.runner.run((tx) =>
      tx.perform(beginMintSwapSource, { ...fixture.preparation, now: 1001 }),
    );
    await fixture.runner.run((tx) =>
      tx.perform(deferMintSwap, {
        id: 'swap',
        now: 1002,
        random: 0.5,
        retryAfter: 99_000,
        error: { category: 'transient', code: 'remote_unavailable' },
      }),
    );
    const before = await fixture.repositories.mintSwap.operationRepository.getById('swap');
    const runtime = processor(
      fixture.service(),
      {
        listActive: async () => stale,
        listDue: async () => stale,
      },
      fixture.events,
    );
    await runtime.start();
    expect(await fixture.repositories.mintSwap.operationRepository.getById('swap')).toEqual(before);
    expect(fixture.requests).toEqual([]);
  });

  it('skips busy parent/child work and does not change its retry evidence', async () => {
    const fixture = await mintSwapFixture(new MemoryRepositories());
    await fixture.create();
    await fixture.prepare();
    const service = fixture.service();
    const entered = deferred();
    const release = deferred();
    const preflight = fixture.dependencies.mintService.refreshAndCommitIfStale;
    fixture.dependencies.mintService.refreshAndCommitIfStale = async (url) => {
      entered.resolve();
      await release.promise;
      return preflight(url);
    };
    const command = service.execute('swap');
    await entered.promise;
    await service.reconcileInBackground('swap');
    await service.repairDue();
    await service.reconcileDuePending();
    const before = await service.getOperation('swap');
    expect(before?.state).toBe('prepared');
    release.resolve();
    await command;
    const unlock = await fixture.dependencies.sourceOperationLock.acquire('source-child');
    const current = await service.getOperation('swap');
    await service.reconcileInBackground('swap');
    await service.repairDue();
    await service.reconcileDuePending();
    expect(await service.getOperation('swap')).toEqual(current);
    unlock();
  });

  it('coalesces hints without inline reconciliation and preserves persisted due time', async () => {
    const fixture = await mintSwapFixture(new MemoryRepositories());
    await fixture.create();
    await fixture.prepare();
    const service = fixture.service();
    const reached = deferred();
    const original = service.reconcileInBackground.bind(service);
    let calls = 0;
    let notify = false;
    spyOn(service, 'reconcileInBackground').mockImplementation(async (id) => {
      calls++;
      await original(id);
      if (notify) reached.resolve();
    });
    const runtime = processor(
      service,
      fixture.repositories.mintSwap.operationRepository,
      fixture.events,
      undefined,
      { processIntervalMs: 5 },
    );
    await runtime.start();
    const count = calls;
    const observed: number[] = [];
    fixture.events.on('mint-swap:updated', () => {
      observed.push(calls);
    });
    for (let index = 0; index < 8; index++)
      fixture.events.emit('mint-swap:updated', {
        operationId: 'swap',
        revision: 1,
        state: 'prepared',
      });
    expect(observed).toEqual(Array(8).fill(count));
    notify = true;
    await reached.promise;
    expect((await service.getOperation('swap'))?.state).toBe('prepared');
    expect(fixture.requests).toEqual([]);
  });

  it('stops during discovery and ignores callbacks already snapshotted by EventBus', async () => {
    const repo = new MemoryRepositories();
    const events = new EventBus<CoreEvents>();
    let stopped = false;
    let stopping: Promise<void> | undefined;
    events.on('mint-swap:updated', () => {
      // Stop before dispatch reaches the processor in the same snapshot.
      stopping = runtime.stop().then(() => {
        stopped = true;
      });
      return stopping;
    });
    const scanEntered = deferred();
    const releaseScan = deferred();
    const reconcile = mock(async () => {});
    const runtime = processor(
      { reconcileInBackground: reconcile },
      {
        listActive: async () => {
          scanEntered.resolve();
          await releaseScan.promise;
          return [mintSwapFixtures().prepared];
        },
        listDue: (now, limit) => repo.mintSwap.operationRepository.listDue(now, limit),
      },
      events,
    );
    const started = runtime.start();
    await scanEntered.promise;
    events.emit('mint-swap:updated', {
      operationId: 'swap',
      revision: 1,
      state: 'prepared',
    });
    expect(stopping).toBeDefined();
    expect(stopped).toBe(false);
    releaseScan.resolve();
    await started;
    await stopping;
    expect(stopped).toBe(true);
    expect(reconcile).not.toHaveBeenCalled();
    expect(runtime.isRunning()).toBe(false);
  });

  it('does not schedule a retry when a child becomes busy after the background check', async () => {
    const fixture = await mintSwapFixture(new MemoryRepositories());
    await fixture.create();
    const before = await fixture.repositories.mintSwap.operationRepository.getById('swap');
    const sourceLock = fixture.dependencies.sourceOperationLock;
    const acquire = sourceLock.acquire.bind(sourceLock);
    let releaseDestination: (() => void) | undefined;
    spyOn(sourceLock, 'acquire').mockImplementation(async (id) => {
      const release = await acquire(id);
      releaseDestination =
        await fixture.dependencies.destinationOperationLock.acquire('destination-child');
      return release;
    });
    try {
      await fixture.service().reconcileInBackground('swap');
      expect(await fixture.repositories.mintSwap.operationRepository.getById('swap')).toEqual(
        before,
      );
      expect(sourceLock.isLocked('source-child')).toBe(false);
    } finally {
      releaseDestination?.();
    }
  });

  it('continues ordinary due discovery after a failed complete enumeration', async () => {
    const repo = new MemoryRepositories();
    await repo.mintSwap.operationRepository.create(mintSwapFixtures().preparing);
    const reached = deferred();
    const runtime = processor(
      {
        reconcileInBackground: async () => {
          reached.resolve();
        },
      },
      {
        listActive: async () => {
          throw new Error('active row unreadable');
        },
        listDue: (now, limit) => repo.mintSwap.operationRepository.listDue(now, limit),
      },
      new EventBus<CoreEvents>(),
      undefined,
      { processIntervalMs: 5 },
    );
    await runtime.start();
    await reached.promise;
    expect(runtime.isRunning()).toBe(true);
  });

  it('drains due discovery on disposal and closes later recovery admission', async () => {
    const fixture = await mintSwapFixture(new MemoryRepositories());
    await fixture.create();
    const service = fixture.service();
    const queries = fixture.repositories.mintSwap.operationRepository;
    const listDue = queries.listDue.bind(queries);
    const entered = deferred();
    const release = deferred();
    const discovery = mock(async (now: number, limit: number) => {
      const candidates = await listDue(now, limit);
      entered.resolve();
      await release.promise;
      return candidates;
    });
    fixture.dependencies.parentQueries = {
      getById: queries.getById.bind(queries),
      listActive: queries.listActive.bind(queries),
      listDue: discovery,
    };
    const recovery = service.recoverDue().then(
      () => undefined,
      (error: unknown) => error,
    );
    await entered.promise;
    let disposed = false;
    const disposal = service.dispose().then(() => {
      disposed = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const disposedBeforeDiscovery = disposed;
    release.resolve();
    const [error] = await Promise.all([recovery, disposal]);
    expect(disposedBeforeDiscovery).toBe(false);
    expect(error).toBeUndefined();
    expect((await queries.getById('swap'))?.state).toBe('preparing');
    expect(fixture.requests).toEqual([]);
    await expect(service.recoverDue()).rejects.toThrow('disposed');
    expect(discovery).toHaveBeenCalledTimes(1);
  });

  it('drains its current worker on final stop and cannot restart', async () => {
    const repo = new MemoryRepositories();
    await repo.mintSwap.operationRepository.create(mintSwapFixtures().prepared);
    const entered = deferred();
    const release = deferred();
    let calls = 0;
    const runtime = processor(
      {
        reconcileInBackground: async () => {
          calls++;
          entered.resolve();
          await release.promise;
        },
      },
      repo.mintSwap.operationRepository,
      new EventBus<CoreEvents>(),
    );
    const first = runtime.start();
    await entered.promise;
    const duplicate = runtime.start();
    const stop = runtime.stop();
    const overlapping = runtime.start();
    release.resolve();
    await Promise.all([first, duplicate, stop, overlapping]);
    expect(calls).toBe(1);
    expect(runtime.isRunning()).toBe(false);
    await runtime.start();
    expect(calls).toBe(1);
  });
});
