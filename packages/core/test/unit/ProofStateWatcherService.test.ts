import { Amount, type ProofState } from '@cashu/cashu-ts';
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { ProofStateWatcherService } from '../../services/watchers/ProofStateWatcherService.ts';
import type { MintAdapter } from '../../infra/MintAdapter.ts';
import { type SubscriptionCallback, SubscriptionManager } from '../../infra/SubscriptionManager.ts';
import { waitFor } from '../waitFor.ts';
import type { CoreProof } from '../../types.ts';
import { buildYHexMapsForSecrets } from '../../utils.ts';
import { createSendEnvironment } from '../fixtures/SendEnvironment.ts';
import { pendingSend } from '../fixtures/SendOperation.ts';
import { testMintKeysetId } from '../fixtures/MintMetadata.ts';

type Notify = SubscriptionCallback<{ Y: string; state: ProofState['state'] }>;
const mintUrl = 'https://mint.test';
const yOf = (secret: string) => buildYHexMapsForSecrets([secret]).yHexBySecret.get(secret)!;
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Real Send persistence, transitions and events. Only subscription transport and remote state are fake.
async function harness(startup = false) {
  const env = await createSendEnvironment();
  const callbacks = new Map<string, Notify>();
  const subscribed = deferred();
  const released = deferred();
  const unsubscribe = mock(async () => released.resolve());
  const finalized = deferred();
  env.eventBus.once('send:finalized', () => finalized.resolve());
  let acquire: (() => Promise<void>) | undefined;
  const subscribe = mock(async (_url: string, _kind: string, filters: string[], cb: Notify) => {
    for (const y of filters) callbacks.set(y, cb);
    subscribed.resolve();
    await acquire?.();
    const remaining = new Set(filters);
    let stopping: Promise<void> | undefined;
    return {
      subId: 'proofs',
      unsubscribe,
      removeFilter: async (filter: string) => {
        remaining.delete(filter);
        if (remaining.size === 0) {
          stopping ??= unsubscribe();
          await stopping;
        }
      },
    };
  });
  const watcher = new ProofStateWatcherService(
    { subscribeBatch: subscribe } as unknown as SubscriptionManager,
    env.repositories.mintRepository,
    env.service,
    env.eventBus,
    env.logger,
    { watchExistingInflightOnStart: startup },
  );
  const seed = async (id: string, secrets = [id], state: CoreProof['state'] = 'inflight') => {
    const proofs: CoreProof[] = secrets.map((secret) => ({
      id: testMintKeysetId(),
      mintUrl,
      unit: 'sat',
      amount: Amount.from(1),
      secret,
      C: `C-${secret}`,
      state,
      usedByOperationId: id,
    }));
    await env.repositories.proofRepository.saveProofs(mintUrl, proofs);
    await env.repositories.sendOperationRepository.create(pendingSend(id, proofs));
    return proofs;
  };
  return {
    ...env,
    watcher,
    subscribe,
    unsubscribe,
    subscribed,
    released,
    finalized,
    whenSpent: (secret: string) => {
      const spent = deferred();
      const off = env.eventBus.on('proofs:state-changed', ({ secrets, state }) => {
        if (state !== 'spent' || !secrets.includes(secret)) return;
        off();
        spent.resolve();
      });
      return spent.promise;
    },
    seed,
    blockAcquisition: (run: () => Promise<void>) => {
      acquire = run;
    },
    notify: (secret: string) => callbacks.get(yOf(secret))!({ Y: yOf(secret), state: 'SPENT' }),
    stateOf: async (secret: string) =>
      (await env.repositories.proofRepository.getProofBySecret(mintUrl, secret))?.state,
  };
}

describe('Proof watcher with real Send coordination', () => {
  const watchers: ProofStateWatcherService[] = [];
  const setup = async (startup = false) => {
    const h = await harness(startup);
    watchers.push(h.watcher);
    return h;
  };
  afterEach(async () => {
    for (const watcher of watchers.splice(0)) await watcher.stop();
  });

  it('commits the last spent proof and Send completion before publishing, including duplicate observations', async () => {
    const h = await setup();
    await h.seed('send', ['first', 'last']);
    await h.watcher.start();
    await h.watcher.watchProof(mintUrl, ['first', 'last']);
    const finalized: string[] = [];
    h.eventBus.on('send:finalized', ({ operationId }) => {
      finalized.push(operationId);
    });
    const committedAtPublication: Promise<unknown>[] = [];
    h.eventBus.on('proofs:state-changed', ({ secrets }) => {
      if (!secrets.includes('last')) return;
      committedAtPublication.push(Promise.all([h.stateOf('last'), h.service.getOperation('send')]));
    });
    const spent = h.whenSpent('first');
    h.notify('first');
    await spent;
    expect(await h.stateOf('first')).toBe('spent');
    expect((await h.service.getOperation('send'))?.state).toBe('pending');
    h.notify('last');
    await Promise.all([h.finalized.promise, h.released.promise]);
    await h.service.applyProofStateObservation('send', ['first', 'last']);
    expect(await Promise.all(committedAtPublication)).toMatchObject([
      ['spent', { state: 'finalized' }],
    ]);
    expect(finalized).toEqual(['send']);
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('applies evidence without a watcher and rolls back proof writes when completion cannot commit', async () => {
    const h = await setup();
    await h.seed('send', ['first', 'last']);
    await h.service.applyProofStateObservation('send', ['first', 'first']);
    const original = h.repositories.withTransaction.bind(h.repositories);
    h.repositories.withTransaction = (work) =>
      original((scope) =>
        work({
          ...scope,
          sendOperationRepository: new Proxy(scope.sendOperationRepository, {
            get(target, key) {
              if (key === 'transition')
                return async () => {
                  throw new Error('storage commit rejected');
                };
              const value = Reflect.get(target, key);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          }),
        }),
      );
    await expect(h.service.applyProofStateObservation('send', ['last'])).rejects.toThrow(
      'storage commit rejected',
    );
    expect(await h.stateOf('last')).toBe('inflight');
    expect((await h.service.getOperation('send'))?.state).toBe('pending');
    h.repositories.withTransaction = original;
    await h.service.applyProofStateObservation('send', ['last']);
    expect((await h.service.getOperation('send'))?.state).toBe('finalized');
  });

  it('reassesses persisted spent proofs without a remote request or a watcher', async () => {
    const h = await setup();
    await h.seed('completed-locally', ['spent'], 'spent');
    await h.seed('waiting');
    await h.service.advancePendingOperation('completed-locally');
    await h.service.advancePendingOperation('waiting');
    expect((await h.service.getOperation('completed-locally'))?.state).toBe('finalized');
    expect((await h.service.getOperation('waiting'))?.state).toBe('pending');
    expect(h.remote.checkProofStates).not.toHaveBeenCalled();
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'rejects stale observations of foreign reservations (swapped: %s)',
    async (swapped) => {
      const h = await setup();
      const proofs = await h.seed('send');
      const secret = swapped ? 'output' : 'send';
      if (swapped) {
        const outputs = [
          { ...proofs[0]!, secret, usedByOperationId: undefined, createdByOperationId: 'send' },
        ];
        await h.repositories.proofRepository.setProofState(mintUrl, ['send'], 'spent');
        await h.repositories.proofRepository.saveProofs(mintUrl, outputs);
        await h.repositories.sendOperationRepository.update(pendingSend('send', proofs, outputs));
      }
      await h.watcher.start();
      await h.watcher.watchProof(mintUrl, [secret]);
      await h.repositories.proofRepository.releaseProofs(mintUrl, [secret]);
      await h.repositories.proofRepository.setProofState(mintUrl, [secret], 'ready');
      await h.repositories.proofRepository.reserveProofs(mintUrl, [secret], 'other-operation');
      await h.repositories.proofRepository.setProofState(mintUrl, [secret], 'inflight');
      h.notify(secret);
      await h.released.promise;
      expect(await h.stateOf(secret)).toBe('inflight');
      expect((await h.service.getOperation('send'))?.state).toBe('pending');
      expect(await h.service.getProofObservationTargets('send')).toEqual([]);
    },
  );

  it('ignores unowned proofs and proofs referencing missing, terminal, or non-Send operations', async () => {
    const h = await setup();
    const proofs = await h.seed('finished', ['terminal']);
    await h.repositories.sendOperationRepository.update({
      ...pendingSend('finished', proofs),
      state: 'finalized',
    });
    await h.repositories.proofRepository.saveProofs(mintUrl, [
      { ...proofs[0]!, secret: 'unowned', usedByOperationId: undefined },
      { ...proofs[0]!, secret: 'missing', usedByOperationId: 'missing-operation' },
      { ...proofs[0]!, secret: 'other', usedByOperationId: 'melt-operation' },
    ]);
    await h.watcher.start();
    await h.watcher.watchProof(mintUrl, ['terminal', 'unowned', 'missing', 'other']);
    expect(h.subscribe).not.toHaveBeenCalled();
    for (const secret of ['terminal', 'unowned', 'missing', 'other'])
      expect(await h.stateOf(secret)).toBe('inflight');
  });

  it('advances from persisted spent proofs even when a delayed event reports inflight', async () => {
    const h = await setup();
    await h.seed('send', ['proof'], 'spent');
    await h.watcher.start();
    h.eventBus.emit('proofs:state-changed', {
      mintUrl,
      secrets: ['proof'],
      state: 'inflight',
    });
    await h.finalized.promise;
    expect((await h.service.getOperation('send'))?.state).toBe('finalized');
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it('completes a tokenless P2PK Send during discovery without a recovery sweep', async () => {
    const h = await setup(true);
    const inputs = await h.seed('legacy', ['input'], 'spent');
    const output = { ...inputs[0]!, secret: 'output', createdByOperationId: 'legacy' };
    await h.repositories.proofRepository.saveProofs(mintUrl, [output]);
    await h.repositories.sendOperationRepository.update({
      ...pendingSend('legacy', inputs, [output]),
      method: 'p2pk',
      methodData: { pubkey: 'pubkey' },
      revision: 0,
      token: undefined,
    });

    await h.watcher.start();
    await h.finalized.promise;
    expect((await h.service.getOperation('legacy'))?.state).toBe('finalized');
    expect(h.remote.open).not.toHaveBeenCalled();
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it('discovers pending subscriptions and locally completed Sends without polling', async () => {
    const h = await setup(true);
    await h.seed('completed-locally', ['spent'], 'spent');
    await h.seed('send', ['first', 'last']);
    await h.watcher.start();
    await h.subscribed.promise;
    expect(h.remote.checkProofStates).not.toHaveBeenCalled();
    expect((await h.service.getOperation('completed-locally'))?.state).toBe('finalized');
    expect((await h.service.getOperation('send'))?.state).toBe('pending');
    expect(h.subscribe.mock.calls[0]![2]).toEqual([yOf('first'), yOf('last')]);
  });

  it('keeps startup discovery disabled while observing new pending Sends', async () => {
    const h = await setup();
    await h.seed('existing');
    await h.watcher.start();
    expect(h.subscribe).not.toHaveBeenCalled();
    const proofs = await h.seed('new');
    h.eventBus.emit('send:pending', {
      mintUrl,
      operationId: 'new',
      operation: pendingSend('new', proofs),
      token: pendingSend('new', proofs).token!,
    });
    await h.subscribed.promise;
    expect(h.subscribe.mock.calls[0]![2]).toEqual([yOf('new')]);
  });

  it('waits for late subscription acquisition and releases it during shutdown', async () => {
    const h = await setup();
    await h.seed('send');
    const acquired = deferred();
    h.blockAcquisition(() => acquired.promise);
    await h.watcher.start();
    const watching = h.watcher.watchProof(mintUrl, ['send']);
    await h.subscribed.promise;
    let stopped = false;
    const stopping = h.watcher.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    acquired.resolve();
    await Promise.all([watching, stopping]);
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    await h.notify('send');
    expect(await h.stateOf('send')).toBe('inflight');
  });

  it('lets a completion listener stop during acquisition without waiting on itself', async () => {
    const h = await setup();
    await h.seed('send');
    await h.watcher.start();
    const stopping = deferred();
    const stopped = deferred();
    h.eventBus.on('send:finalized', async () => {
      stopping.resolve();
      await h.watcher.stop();
      stopped.resolve();
    });
    h.blockAcquisition(async () => {
      await h.notify('send');
      await stopping.promise;
    });
    await h.watcher.watchProof(mintUrl, ['send']);
    await stopped.promise;
    expect(h.watcher.isRunning()).toBe(false);
    expect((await h.service.getOperation('send'))?.state).toBe('finalized');
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('releases a late subscription when its Send completed during acquisition', async () => {
    const h = await setup();
    await h.seed('send');
    const acquired = deferred();
    h.blockAcquisition(() => acquired.promise);
    await h.watcher.start();
    const watching = h.watcher.watchProof(mintUrl, ['send']);
    await h.subscribed.promise;
    await h.service.applyProofStateObservation('send', ['send']);
    acquired.resolve();
    await watching;
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    await h.watcher.stop();
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('releases a late subscription to a spent proof even while its Send remains pending', async () => {
    const h = await setup();
    await h.seed('send', ['first', 'last']);
    const acquired = deferred();
    h.blockAcquisition(() => acquired.promise);
    await h.watcher.start();
    const watching = h.watcher.watchProof(mintUrl, ['first']);
    await h.subscribed.promise;
    const spent = h.whenSpent('first');
    h.notify('first');
    await spent;
    acquired.resolve();
    await watching;
    expect((await h.service.getOperation('send'))?.state).toBe('pending');
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    await h.watcher.stop();
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('does not resurrect a spent proof from an older discovery read', async () => {
    const h = await setup();
    await h.seed('send', ['first', 'last']);
    await h.watcher.start();
    const reading = deferred();
    const resume = deferred();
    const proofs = h.repositories.proofRepository;
    const read = proofs.getProofsBySecrets.bind(proofs);
    proofs.getProofsBySecrets = async (url, secrets) => {
      const result = await read(url, secrets);
      if (secrets.includes('last')) {
        proofs.getProofsBySecrets = read;
        reading.resolve();
        await resume.promise;
      }
      return result;
    };
    const watching = h.watcher.watchProof(mintUrl, ['first']);
    await reading.promise;
    await proofs.setProofState(mintUrl, ['first'], 'spent');
    h.eventBus.emit('proofs:state-changed', { mintUrl, secrets: ['first'], state: 'spent' });
    resume.resolve();
    await watching;
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it('discards a trust read that started before the mint was untrusted', async () => {
    const h = await setup();
    await h.seed('send');
    await h.watcher.start();
    const checking = deferred();
    const resume = deferred();
    const mints = h.repositories.mintRepository;
    const isTrusted = mints.isTrustedMint.bind(mints);
    mints.isTrustedMint = async (url) => {
      const trusted = await isTrusted(url);
      checking.resolve();
      await resume.promise;
      return trusted;
    };
    const watching = h.watcher.watchProof(mintUrl, ['send']);
    await checking.promise;
    await mints.setMintTrusted(mintUrl, false);
    const cleanup = h.watcher.stopWatchingMint(mintUrl);
    resume.resolve();
    await Promise.all([watching, cleanup]);
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it('watches a proof requested again after its mint was untrusted during acquisition', async () => {
    const h = await setup();
    await h.seed('send', ['first', 'last']);
    const acquired = deferred();
    // Only the first acquisition is held; later ones subscribe immediately.
    h.blockAcquisition(async () => {
      h.blockAcquisition(async () => {});
      await acquired.promise;
    });
    await h.watcher.start();
    try {
      const revoked = h.watcher.watchProof(mintUrl, ['first', 'last']);
      await h.subscribed.promise;
      const revokedNotify = h.subscribe.mock.calls[0]![3];
      await h.repositories.mintRepository.setMintTrusted(mintUrl, false);
      let retired = false;
      const cleanup = h.watcher.stopWatchingMint(mintUrl).then(() => {
        retired = true;
      });
      await h.repositories.mintRepository.setMintTrusted(mintUrl, true);
      await h.watcher.watchProof(mintUrl, ['first', 'last']);
      expect(h.subscribe).toHaveBeenCalledTimes(2);
      expect(retired).toBe(false);
      acquired.resolve();
      await Promise.all([revoked, cleanup]);
      expect(h.unsubscribe).toHaveBeenCalledTimes(1);
      const spent = h.whenSpent('last');
      revokedNotify({ Y: yOf('first'), state: 'SPENT' });
      h.notify('last');
      await spent;
      expect(await h.stateOf('first')).toBe('inflight');
      h.notify('first');
      await h.finalized.promise;
      expect(await h.stateOf('first')).toBe('spent');
    } finally {
      // Never leave a blocked acquisition behind if an assertion fails.
      acquired.resolve();
    }
  });

  it('allows a new watch while the revoked subscription is still closing', async () => {
    const h = await setup();
    await h.seed('send', ['first', 'last']);
    await h.watcher.start();
    await h.watcher.watchProof(mintUrl, ['first', 'last']);
    const oldNotify = h.subscribe.mock.calls[0]![3];
    const closing = deferred();
    const release = deferred();
    h.unsubscribe.mockImplementationOnce(async () => {
      closing.resolve();
      await release.promise;
    });
    const cleanup = h.watcher.stopWatchingMint(mintUrl);
    try {
      await closing.promise;
      await h.watcher.watchProof(mintUrl, ['first', 'last']);
      expect(h.subscribe).toHaveBeenCalledTimes(2);
      const spent = h.whenSpent('last');
      oldNotify({ Y: yOf('first'), state: 'SPENT' });
      h.notify('last');
      await spent;
      expect(await h.stateOf('first')).toBe('inflight');
    } finally {
      release.resolve();
      await cleanup;
    }
    h.notify('first');
    await Promise.all([h.finalized.promise, h.released.promise]);
    expect(await h.stateOf('first')).toBe('spent');
    expect(h.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer acquisition owning its proof when a revoked one finishes first', async () => {
    const h = await setup();
    await h.seed('send');
    const first = deferred();
    const second = deferred();
    const acquiringSecond = deferred();
    h.blockAcquisition(async () => {
      h.blockAcquisition(async () => {
        h.blockAcquisition(async () => {});
        acquiringSecond.resolve();
        await second.promise;
      });
      await first.promise;
    });
    await h.watcher.start();
    try {
      const revoked = h.watcher.watchProof(mintUrl, ['send']);
      await h.subscribed.promise;
      const cleanup = h.watcher.stopWatchingMint(mintUrl);
      const current = h.watcher.watchProof(mintUrl, ['send']);
      await acquiringSecond.promise;
      expect(h.subscribe).toHaveBeenCalledTimes(2);
      first.resolve();
      await Promise.all([revoked, cleanup]);
      // The second acquisition still owns the proof, so a third request must not subscribe again.
      await h.watcher.watchProof(mintUrl, ['send']);
      expect(h.subscribe).toHaveBeenCalledTimes(2);
      second.resolve();
      await current;
      expect(h.unsubscribe).toHaveBeenCalledTimes(1);
      h.notify('send');
      await h.finalized.promise;
      expect(await h.stateOf('send')).toBe('spent');
    } finally {
      // Never leave a blocked acquisition behind if an assertion fails.
      first.resolve();
      second.resolve();
    }
  });

  it('waits for subscription cleanup already started by a notification', async () => {
    const h = await setup();
    await h.seed('send');
    const cleaning = deferred();
    const cleaned = deferred();
    h.unsubscribe.mockImplementation(async () => {
      cleaning.resolve();
      await cleaned.promise;
    });
    await h.watcher.start();
    await h.watcher.watchProof(mintUrl, ['send']);
    h.notify('send');
    await cleaning.promise;
    let stopped = false;
    const stopping = h.watcher.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    cleaned.resolve();
    await stopping;
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('lets started proof application finish after stop without admitting another notification', async () => {
    const h = await setup();
    await h.seed('send', ['first', 'last']);
    await h.watcher.start();
    await h.watcher.watchProof(mintUrl, ['first', 'last']);
    const applying = deferred();
    const resume = deferred();
    const original = h.repositories.withTransaction.bind(h.repositories);
    h.repositories.withTransaction = async (work) => {
      applying.resolve();
      await resume.promise;
      return original(work);
    };
    const spent = h.whenSpent('first');
    h.notify('first');
    await applying.promise;
    await h.watcher.stop();
    await h.notify('last');
    expect(await h.stateOf('first')).toBe('inflight');
    resume.resolve();
    await spent;
    expect(await h.stateOf('first')).toBe('spent');
    expect(await h.stateOf('last')).toBe('inflight');
    expect((await h.service.getOperation('send'))?.state).toBe('pending');
  });

  it('retries a failed SPENT proof application on the next polling turn in polling-only mode', async () => {
    const env = await createSendEnvironment();
    const proofs: CoreProof[] = [
      {
        id: testMintKeysetId(),
        mintUrl,
        unit: 'sat',
        amount: Amount.from(1),
        secret: 'retry-secret',
        C: 'C-retry-secret',
        state: 'inflight',
        usedByOperationId: 'send-retry',
      },
    ];
    await env.repositories.proofRepository.saveProofs(mintUrl, proofs);
    await env.repositories.sendOperationRepository.create(pendingSend('send-retry', proofs));

    let applyAttempts = 0;
    const originalApply = env.service.applyProofStateObservation.bind(env.service);
    env.service.applyProofStateObservation = async (...args) => {
      applyAttempts++;
      if (applyAttempts === 1) throw new Error('transient repository failure');
      return originalApply(...args);
    };

    const subs = new SubscriptionManager({
      mintAdapter: {
        checkProofStates: mock(async (_url: string, ys: string[]) =>
          ys.map((Y) => ({ Y, state: 'SPENT' as const })),
        ),
      } as unknown as MintAdapter,
      options: { fastPollingIntervalMs: 5 },
      logger: env.logger,
    });
    let finalized = false;
    env.eventBus.on('send:finalized', ({ operationId }) => {
      if (operationId === 'send-retry') finalized = true;
    });
    const watcher = new ProofStateWatcherService(
      subs,
      env.repositories.mintRepository,
      env.service,
      env.eventBus,
      env.logger,
      { watchExistingInflightOnStart: false },
    );
    watchers.push(watcher);
    try {
      await watcher.start();
      await watcher.watchProof(mintUrl, ['retry-secret']);
      await waitFor(() => finalized, 2000);
      expect((await env.service.getOperation('send-retry'))?.state).toBe('finalized');
      expect(applyAttempts).toBe(2);
    } finally {
      await watcher.stop();
      subs.closeAll();
    }
  });

  it('does not reinstall a proof finalized while removing stale filters during acquisition', async () => {
    const env = await createSendEnvironment();
    const firstProofs: CoreProof[] = [
      {
        id: testMintKeysetId(),
        mintUrl,
        unit: 'sat',
        amount: Amount.from(1),
        secret: 'first-secret',
        C: 'C-first',
        state: 'inflight',
        usedByOperationId: 'send-1',
      },
    ];
    const secondProofs: CoreProof[] = [
      {
        id: testMintKeysetId(),
        mintUrl,
        unit: 'sat',
        amount: Amount.from(1),
        secret: 'second-secret',
        C: 'C-second',
        state: 'inflight',
        usedByOperationId: 'send-2',
      },
    ];
    await env.repositories.proofRepository.saveProofs(mintUrl, [...firstProofs, ...secondProofs]);
    await env.repositories.sendOperationRepository.create(pendingSend('send-1', firstProofs));
    await env.repositories.sendOperationRepository.create(pendingSend('send-2', secondProofs));

    const subscribeEntered = deferred();
    const subscribeRelease = deferred();
    const removingFirst = deferred();
    const releaseRemoveFirst = deferred();
    const removedFilters: string[] = [];
    const subscribeBatch = mock(
      async (_url: string, _kind: string, _filters: readonly string[]) => {
        subscribeEntered.resolve();
        await subscribeRelease.promise;
        return {
          subId: 'batch-1',
          unsubscribe: mock(async () => {}),
          removeFilter: mock(async (y: string) => {
            removedFilters.push(y);
            if (y === yOf('first-secret')) {
              removingFirst.resolve();
              await releaseRemoveFirst.promise;
            }
          }),
        };
      },
    );

    const watcher = new ProofStateWatcherService(
      { subscribeBatch } as unknown as SubscriptionManager,
      env.repositories.mintRepository,
      env.service,
      env.eventBus,
      env.logger,
      { watchExistingInflightOnStart: false },
    );
    watchers.push(watcher);
    await watcher.start();

    const watching = watcher.watchProof(mintUrl, ['first-secret', 'second-secret']);
    await subscribeEntered.promise;
    // Retire first Send before subscribeBatch resolves.
    env.eventBus.emit('send:finalized', {
      mintUrl,
      operationId: 'send-1',
      operation: pendingSend('send-1', firstProofs) as never,
    });
    subscribeRelease.resolve();
    await removingFirst.promise;

    // Retire second Send while acquireProofWatch is yielded removing first-secret's stale filter.
    env.eventBus.emit('send:finalized', {
      mintUrl,
      operationId: 'send-2',
      operation: pendingSend('send-2', secondProofs) as never,
    });
    releaseRemoveFirst.resolve();
    await watching;

    expect(removedFilters).toContain(yOf('first-secret'));
    expect(removedFilters).toContain(yOf('second-secret'));
  });

  it('retries SPENT after a failed write when a witnessed SPENT poll overlaps the first write', async () => {
    const env = await createSendEnvironment();
    const proofs: CoreProof[] = [
      {
        id: testMintKeysetId(),
        mintUrl,
        unit: 'sat',
        amount: Amount.from(1),
        secret: 'inflight-retry-secret',
        C: 'C-inflight-retry',
        state: 'inflight',
        usedByOperationId: 'send-inflight-retry',
      },
    ];
    await env.repositories.proofRepository.saveProofs(mintUrl, proofs);
    await env.repositories.sendOperationRepository.create(
      pendingSend('send-inflight-retry', proofs),
    );

    const firstWriteStarted = deferred();
    const releaseFirstWrite = deferred();
    let applyAttempts = 0;
    const origApply = env.service.applyProofStateObservation.bind(env.service);
    env.service.applyProofStateObservation = async (opId, secrets) => {
      applyAttempts++;
      if (applyAttempts === 1) {
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
        throw new Error('transient storage failure');
      }
      return origApply(opId, secrets);
    };

    const listeners = new Map<string, Set<(evt: any) => void>>();
    const socket = {
      send: mock((_data: string) => {}),
      close: mock(() => {}),
      addEventListener(type: string, listener: (evt: any) => void) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(listener);
      },
      removeEventListener(type: string, listener: (evt: any) => void) {
        listeners.get(type)?.delete(listener);
      },
    };
    const pollGate = deferred();
    let polls = 0;
    const subs = new SubscriptionManager({
      mintAdapter: {
        checkProofStates: mock(async (_url: string, ys: string[]) => {
          await pollGate.promise;
          polls++;
          return ys.map((Y) => ({ Y, state: 'SPENT', witness: '{"signatures":["sig"]}' }));
        }),
      } as unknown as MintAdapter,
      wsFactory: () => socket,
      options: { fastPollingIntervalMs: 5, slowPollingIntervalMs: 5 },
      logger: env.logger,
    });

    let finalized = false;
    env.eventBus.on('send:finalized', ({ operationId }) => {
      if (operationId === 'send-inflight-retry') finalized = true;
    });

    const watcher = new ProofStateWatcherService(
      subs,
      env.repositories.mintRepository,
      env.service,
      env.eventBus,
      env.logger,
      { watchExistingInflightOnStart: false },
    );
    watchers.push(watcher);
    try {
      await watcher.start();
      await watcher.watchProof(mintUrl, ['inflight-retry-secret']);
      for (const listener of listeners.get('open') ?? []) listener({ type: 'open' });
      const subscribeCall = socket.send.mock.calls.find(
        ([raw]: [string]) => JSON.parse(raw).method === 'subscribe',
      );
      const subId = JSON.parse(subscribeCall![0]).params.subId as string;

      // WS SPENT (no witness) starts the first write and pauses in flight.
      for (const listener of listeners.get('message') ?? []) {
        listener({
          data: JSON.stringify({
            jsonrpc: '2.0',
            method: 'subscribe',
            params: { subId, payload: { Y: yOf('inflight-retry-secret'), state: 'SPENT' } },
          }),
        });
      }
      await firstWriteStarted.promise;

      // While write #1 is in flight, the watcher retains repeated SPENT evidence from polling.
      pollGate.resolve();
      await waitFor(() => polls >= 2, 1000);

      // Fail write #1; the retained evidence must retry and finalize the Send.
      releaseFirstWrite.resolve();
      await waitFor(() => finalized, 2000);
      expect(applyAttempts).toBe(2);
      expect((await env.service.getOperation('send-inflight-retry'))?.state).toBe('finalized');
    } finally {
      await watcher.stop();
      subs.dispose();
    }
  });

  it('does not unsubscribe a replacement proof watch during stale-filter cleanup of an old acquisition', async () => {
    const env = await createSendEnvironment();
    const firstProofs: CoreProof[] = [
      {
        id: testMintKeysetId(),
        mintUrl,
        unit: 'sat',
        amount: Amount.from(1),
        secret: 'old-first-secret',
        C: 'C-old-first',
        state: 'inflight',
        usedByOperationId: 'send-old-1',
      },
    ];
    const secondProofs: CoreProof[] = [
      {
        id: testMintKeysetId(),
        mintUrl,
        unit: 'sat',
        amount: Amount.from(1),
        secret: 'shared-second-secret',
        C: 'C-shared-second',
        state: 'inflight',
        usedByOperationId: 'send-old-2',
      },
    ];
    await env.repositories.proofRepository.saveProofs(mintUrl, [...firstProofs, ...secondProofs]);
    await env.repositories.sendOperationRepository.create(pendingSend('send-old-1', firstProofs));
    await env.repositories.sendOperationRepository.create(pendingSend('send-old-2', secondProofs));

    const firstSubEntered = deferred();
    const releaseFirstSub = deferred();
    const removingStaleFirst = deferred();
    const releaseRemovingStaleFirst = deferred();
    const oldRemoved: string[] = [];
    const replacementRemoved: string[] = [];
    let batchCount = 0;

    const subscribeBatch = mock(
      async (_url: string, _kind: string, _filters: readonly string[]) => {
        batchCount++;
        if (batchCount === 1) {
          firstSubEntered.resolve();
          await releaseFirstSub.promise;
          return {
            subId: 'batch-old',
            unsubscribe: mock(async () => {}),
            removeFilter: mock(async (y: string) => {
              oldRemoved.push(y);
              if (y === yOf('old-first-secret')) {
                removingStaleFirst.resolve();
                await releaseRemovingStaleFirst.promise;
              }
            }),
          };
        }
        return {
          subId: 'batch-replacement',
          unsubscribe: mock(async () => {}),
          removeFilter: mock(async (y: string) => {
            replacementRemoved.push(y);
          }),
        };
      },
    );

    const watcher = new ProofStateWatcherService(
      { subscribeBatch } as unknown as SubscriptionManager,
      env.repositories.mintRepository,
      env.service,
      env.eventBus,
      env.logger,
      { watchExistingInflightOnStart: false },
    );
    watchers.push(watcher);
    await watcher.start();

    const oldWatch = watcher.watchProof(mintUrl, ['old-first-secret', 'shared-second-secret']);
    await firstSubEntered.promise;
    // Finalize send-old-1 before subscribeBatch #1 resolves so old-first-secret becomes stale.
    env.eventBus.emit('send:finalized', {
      mintUrl,
      operationId: 'send-old-1',
      operation: pendingSend('send-old-1', firstProofs) as never,
    });
    releaseFirstSub.resolve();
    await removingStaleFirst.promise;

    // While old acquisition yields removing old-first-secret, untrust and re-watch shared-second-secret.
    const cleanup = watcher.stopWatchingMint(mintUrl);
    await watcher.watchProof(mintUrl, ['shared-second-secret']);
    expect(batchCount).toBe(2);

    // Let old acquisition finish; it must NOT unsubscribe batch-replacement!
    releaseRemovingStaleFirst.resolve();
    await Promise.all([oldWatch, cleanup]);

    expect(replacementRemoved).toEqual([]);
    expect(oldRemoved).toContain(yOf('old-first-secret'));
    expect(oldRemoved).toContain(yOf('shared-second-secret'));
  });
});
