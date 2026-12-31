import { createNewMintKeys, serializeMintKeys } from '@cashu/cashu-ts';
import {
  Amount,
  MemoryRepositories,
  type Manager,
  type PreparedSendOperation,
} from '@cashu/coco-core';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { Activity, useLayoutEffect, type ReactNode } from 'react';
import { afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import { openSession } from '../../test/session';
import { createDeferred, createHookWrapper } from '../../test/testUtils';
import { ManagerProvider } from '../providers/Manager';
import { useSendOperation, type SendOperationExecuteResult } from './useSendOperation';

const managers: Manager[] = [];

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  for (const manager of managers.splice(0)) await manager.dispose();
});

// Start with a reserved exact-match input so execute and cancel use real transactions
// and publish real lifecycle events without needing a network request.
async function wallet(value = 8) {
  const repo = new MemoryRepositories();
  const prepared: PreparedSendOperation = {
    id: 'same-id',
    mintUrl: 'https://mint.test',
    state: 'prepared',
    method: 'default',
    methodData: {},
    amount: Amount.from(value),
    unit: 'sat',
    inputAmount: Amount.from(value),
    fee: Amount.zero(),
    needsSwap: false,
    inputProofSecrets: ['input'],
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
  };
  await repo.sendOperationRepository.create(prepared);
  await repo.proofRepository.saveProofs(prepared.mintUrl, [
    {
      id: '0000000000000000',
      mintUrl: prepared.mintUrl,
      amount: prepared.amount,
      unit: prepared.unit,
      secret: 'input',
      C: 'test-signature',
      state: 'ready',
      usedByOperationId: prepared.id,
    },
  ]);
  const read = repo.sendOperationRepository.getById;
  const get = vi.fn(read);
  // Delay delivery after the repository's read lock is released, so writes can commit.
  repo.sendOperationRepository = new Proxy(repo.sendOperationRepository, {
    get: (target, key) => (key === 'getById' ? get : Reflect.get(target, key)),
  });
  const seed = crypto.getRandomValues(new Uint8Array(64));
  async function startSession() {
    const manager = await openSession(repo, seed);
    managers.push(manager);
    return manager;
  }
  const manager = await startSession();
  get.mockClear();

  function delayRead() {
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    get.mockImplementationOnce(async (id: string) => {
      const snapshot = await read(id);
      started.resolve();
      await release.promise;
      return snapshot;
    });
    return { started: started.promise, release: release.resolve, fail: release.reject };
  }

  return {
    manager,
    repo,
    startSession,
    prepared,
    get,
    delayRead,
    wrapper: createHookWrapper(manager),
  };
}

const mintUrl = 'https://mint.test';
const input = { mintUrl, amount: 8 };

// A cached mint and an unreserved exact match let the real Manager prepare a new Send.
async function fundedWallet() {
  const session = await wallet();
  const { repo } = session;
  const keys = createNewMintKeys(4);
  const keypairs = serializeMintKeys(keys.pubKeys);
  const now = Math.floor(Date.now() / 1000);
  await repo.mintRepository.addNewMint({
    mintUrl,
    name: 'Test Mint',
    trusted: true,
    createdAt: now,
    updatedAt: now,
    mintInfo: {
      name: 'Test Mint',
      version: '1.0.0',
      pubkey: keypairs['1'],
      contact: [],
      nuts: { '4': { methods: [], disabled: false }, '5': { methods: [], disabled: false } },
    },
  });
  await repo.keysetRepository.addKeyset({
    mintUrl,
    id: keys.keysetId,
    keypairs,
    unit: 'sat',
    active: true,
    feePpk: 0,
  });
  await repo.proofRepository.saveProofs(mintUrl, [
    {
      id: keys.keysetId,
      mintUrl,
      amount: Amount.from(8),
      unit: 'sat',
      secret: 'available',
      C: keypairs['8'],
      state: 'ready',
    },
  ]);
  return session;
}

function changingManager(initial: Manager) {
  let manager = initial;
  return {
    wrapper: ({ children }: { children: ReactNode }) => (
      <ManagerProvider manager={manager}>{children}</ManagerProvider>
    ),
    switchTo(next: Manager) {
      manager = next;
    },
  };
}

it('shares a read across StrictMode observers and keeps the remaining observer subscribed', async () => {
  const { manager, prepared, get, wrapper } = await wallet();
  const subscribe = manager.on.bind(manager);
  const on = vi
    .spyOn(manager, 'on')
    .mockImplementation((...args: Parameters<Manager['on']>) => vi.fn(subscribe(...args)));
  const first = renderHook(() => useSendOperation(prepared.id), { wrapper, reactStrictMode: true });
  const registrations = on.mock.calls.length;
  const second = renderHook(() => useSendOperation(prepared.id), {
    wrapper,
    reactStrictMode: true,
  });
  const third = renderHook(() => useSendOperation(prepared.id), { wrapper });

  await waitFor(() => expect(first.result.current.operation).toEqual(prepared));
  expect(second.result.current.operation).toBe(first.result.current.operation);
  expect(get).toHaveBeenCalledTimes(1);
  expect(on).toHaveBeenCalledTimes(registrations);

  act(() => first.result.current.reset());
  second.unmount();
  await act(async () => {
    await manager.ops.send.execute(prepared.id);
  });
  expect(first.result.current.operation).toBeNull();
  expect(third.result.current.operation?.state).toBe('pending');
  third.unmount();
  for (const unsubscribe of on.mock.results) expect(unsubscribe.value).toHaveBeenCalledOnce();

  // A new observer after the last one left starts a fresh subscription without a cached token.
  const next = renderHook(() => useSendOperation(prepared), { wrapper });
  expect(on.mock.calls.length).toBeGreaterThan(registrations);
  expect(next.result.current.operation).toEqual(prepared);
});

it('keeps the latest Send when React hides and reconnects the only observer', async () => {
  const { manager, prepared, wrapper } = await wallet();
  function Observer() {
    const { operation } = useSendOperation(prepared);
    return <output>{operation?.state}</output>;
  }
  const page = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <Observer />
    </Activity>
  );
  const view = render(page('visible'), { wrapper });
  expect(view.container.textContent).toBe('prepared');
  await act(async () => {
    await manager.ops.send.execute(prepared.id);
  });
  expect(view.container.textContent).toBe('pending');

  view.rerender(page('hidden'));
  view.rerender(page('visible'));
  expect(view.container.textContent).toBe('pending');

  // An unrelated mount starts fresh. Reconnecting reconciles the two snapshots.
  view.rerender(page('hidden'));
  const peer = renderHook(() => useSendOperation(prepared), { wrapper });
  expect(peer.result.current.operation?.state).toBe('prepared');
  view.rerender(page('visible'));
  expect(view.container.textContent).toBe('pending');
  expect(peer.result.current.operation?.state).toBe('pending');
});

it('shares an action result even when the initiating observer resets before it arrives', async () => {
  const { startSession, prepared, delayRead, wrapper } = await wallet();
  const first = renderHook(() => useSendOperation(prepared), { wrapper });
  const second = renderHook(() => useSendOperation(prepared), { wrapper });
  // Another session changes storage without emitting an event on this Manager.
  const writer = await startSession();
  await writer.ops.send.cancel(prepared.id);
  const read = delayRead();
  let refresh!: ReturnType<typeof first.result.current.refresh>;
  act(() => {
    refresh = first.result.current.refresh();
  });
  await read.started;
  act(() => first.result.current.reset());
  await act(async () => {
    read.release();
    await refresh;
  });
  expect(first.result.current.operation).toBeNull();
  expect(first.result.current.pending).toBeNull();
  expect(second.result.current.operation?.state).toBe('rolled_back');
  expect(second.result.current.pending).toBeNull();
});

it('orders object bindings and delayed reads by revision, including legacy records', async () => {
  const { prepared, wrapper, delayRead, manager } = await wallet();
  const read = delayRead();
  const first = renderHook(() => useSendOperation(prepared.id), { wrapper });
  await read.started;
  const { operation } = await act(() => manager.ops.send.execute(prepared.id));
  const newer = { ...operation, revision: 2, updatedAt: 0 };
  const second = renderHook(() => useSendOperation(newer), { wrapper });
  const older = renderHook(() => useSendOperation({ ...prepared, revision: 1, updatedAt: 100 }), {
    wrapper,
  });
  const legacy = renderHook(
    () => useSendOperation({ ...prepared, revision: undefined, updatedAt: 200 }),
    { wrapper },
  );
  await act(async () => read.release());
  for (const observer of [first, second, older, legacy]) {
    expect(observer.result.current.operation).toBe(newer);
  }
});

it('rereads an object-bound Send when returning to the original Manager', async () => {
  const { startSession, manager, prepared } = await wallet();
  const other = await startSession();
  const provider = changingManager(manager);
  const { result, rerender } = renderHook(() => useSendOperation(prepared), provider);
  provider.switchTo(other);
  rerender();
  await waitFor(() => expect(result.current.operation).toEqual(prepared));
  await act(async () => {
    await other.ops.send.cancel(prepared.id);
  });
  expect(result.current.operation?.state).toBe('rolled_back');

  provider.switchTo(manager);
  rerender();
  await waitFor(() => expect(result.current.operation?.state).toBe('rolled_back'));
});

it('isolates identical IDs across Managers even when a previous read completes late', async () => {
  const a = await wallet();
  const b = await wallet(4);
  const read = a.delayRead();
  const provider = changingManager(a.manager);
  const { result, rerender } = renderHook(() => useSendOperation(a.prepared.id), provider);
  await read.started;
  provider.switchTo(b.manager);
  rerender();
  await waitFor(() => expect(result.current.operation).toEqual(b.prepared));
  const other = renderHook(() => useSendOperation(a.prepared), { wrapper: a.wrapper });
  await act(async () => {
    read.release();
    await a.manager.ops.send.execute(a.prepared.id);
  });
  expect(other.result.current.operation?.state).toBe('pending');
  expect(result.current.operation).toEqual(b.prepared);
});

it('does not rejoin an abandoned read on a same-turn round trip between Managers', async () => {
  const a = await wallet();
  const b = await wallet(4);
  const writer = await a.startSession();
  const read = a.delayRead();
  const provider = changingManager(a.manager);
  const { result, rerender } = renderHook(() => useSendOperation(a.prepared.id), provider);
  await read.started;
  await writer.ops.send.cancel(a.prepared.id);
  provider.switchTo(b.manager);
  rerender();
  provider.switchTo(a.manager);
  rerender();
  await act(async () => read.release());
  expect(result.current.operation?.state).toBe('rolled_back');
});

it.each(['old', 'fresh'] as const)(
  'replaces a shared read on return to a Manager when the %s read finishes first',
  async (first: 'old' | 'fresh') => {
    const { manager, prepared, startSession, delayRead, wrapper } = await wallet();
    const other = await startSession();
    const old = delayRead();
    const provider = changingManager(manager);
    const moving = renderHook(() => useSendOperation(prepared.id), provider);
    await old.started;
    const staying = renderHook(() => useSendOperation(prepared.id), { wrapper });

    provider.switchTo(other);
    moving.rerender();
    await waitFor(() => expect(moving.result.current.operation?.state).toBe('prepared'));
    await act(async () => {
      await other.ops.send.cancel(prepared.id);
    });
    expect(moving.result.current.operation?.state).toBe('rolled_back');

    const fresh = delayRead();
    provider.switchTo(manager);
    moving.rerender();
    await fresh.started;
    if (first === 'old') {
      await act(async () => old.release());
      expect(staying.result.current.operation).toBeNull();
      expect(staying.result.current.isLoading).toBe(true);
      expect(moving.result.current.operation).toBeNull();
    }
    await act(async () => fresh.release());
    expect(moving.result.current.operation?.state).toBe('rolled_back');
    expect(staying.result.current.operation).toBe(moving.result.current.operation);
    expect(staying.result.current.readError).toBeNull();
    expect(moving.result.current.readError).toBeNull();
    if (first === 'fresh') {
      await act(async () => old.release());
      expect(staying.result.current.operation?.state).toBe('rolled_back');
      expect(moving.result.current.operation).toBe(staying.result.current.operation);
    }
  },
);

it('keeps a late execution result and failed reread on the originating Manager', async () => {
  const a = await wallet();
  const b = await wallet(4);
  const provider = changingManager(a.manager);
  const { result, rerender } = renderHook(() => useSendOperation(a.prepared), provider);
  const other = renderHook(() => useSendOperation(a.prepared), { wrapper: a.wrapper });
  const read = a.delayRead();
  const error = new Error('original session unavailable');
  const off = a.manager.on('send:pending', () => {
    a.get.mockRejectedValueOnce(error);
  });
  let execution!: Promise<SendOperationExecuteResult>;
  act(() => {
    execution = result.current.execute();
  });
  await read.started;
  provider.switchTo(b.manager);
  rerender();
  await waitFor(() => expect(result.current.operation).toEqual(b.prepared));
  const executed = await act(async () => {
    read.release();
    return execution;
  });
  off();
  expect(other.result.current.operation).toEqual(executed.operation);
  expect(other.result.current.readError).toBe(error);
  expect(result.current.operation).toEqual(b.prepared);
  expect(result.current.readError).toBeNull();
});

it('clears the previous token while the replacement Manager loads the same ID', async () => {
  const a = await wallet();
  const b = await wallet(4);
  const provider = changingManager(a.manager);
  const { result, rerender } = renderHook(() => useSendOperation(a.prepared), provider);
  const executed = await act(() => result.current.execute());
  expect(result.current.operation).toMatchObject({ state: 'pending', token: executed.token });

  const read = b.delayRead();
  provider.switchTo(b.manager);
  rerender();
  await read.started;
  expect(result.current.operation).toBeNull();
  expect(result.current.isLoading).toBe(true);
  await act(async () => read.release());
  expect(result.current.operation).toEqual(b.prepared);
});

it('keeps a layout-effect execution pending when an ID observer mounts with a shared record', async () => {
  const { prepared, wrapper, delayRead } = await wallet();
  const first = renderHook(() => useSendOperation(prepared), { wrapper });
  const read = delayRead();
  let execution: Promise<SendOperationExecuteResult> | undefined;
  const { result } = renderHook(
    () => {
      const send = useSendOperation(prepared.id);
      const { operation, execute } = send;
      useLayoutEffect(() => {
        if (operation) execution ??= execute();
      }, [operation, execute]);
      return send;
    },
    { wrapper },
  );
  await act(async () => {
    await read.started;
  });
  expect(execution).toBeDefined();
  expect(result.current.pending).toBe('execute');
  expect(result.current.isLoading).toBe(false);
  await expect(result.current.cancel()).rejects.toThrow('Operation already in progress');
  await act(async () => {
    read.release();
    await execution;
  });
  expect(result.current.readError).toBeNull();
  expect(result.current.operation?.state).toBe('pending');
  expect(first.result.current.operation).toBe(result.current.operation);
  expect(first.result.current.pending).toBeNull();
});

it('can reset, prepare and execute immediately before React commits the new selection', async () => {
  const { prepared, wrapper, delayRead, manager } = await fundedWallet();
  const old = delayRead();
  const { result } = renderHook(() => useSendOperation(prepared.id), {
    wrapper,
    reactStrictMode: true,
  });
  await old.started;
  const send = result.current;
  expectTypeOf(send.execute).parameters.toEqualTypeOf<[options?: { memo?: string }]>();
  expectTypeOf(send.execute).returns.toEqualTypeOf<ReturnType<Manager['ops']['send']['execute']>>();
  expectTypeOf(send.cancel).parameters.toEqualTypeOf<[]>();
  expectTypeOf(send.reclaim).toEqualTypeOf<() => Promise<void>>();
  expectTypeOf(send.finalize).toEqualTypeOf<() => Promise<void>>();
  expectTypeOf(send.refresh).parameters.toEqualTypeOf<[]>();
  expectTypeOf(send.prepare).toEqualTypeOf<Manager['ops']['send']['prepare']>();
  expectTypeOf(send.pending).toEqualTypeOf<
    'prepare' | 'execute' | 'refresh' | 'cancel' | 'reclaim' | 'finalize' | null
  >();
  expectTypeOf(send).not.toHaveProperty('listPrepared');
  expectTypeOf(send).not.toHaveProperty('listInFlight');
  const executed = await act(async () => {
    send.reset();
    const next = await send.prepare(input);
    expect(next.id).not.toBe(prepared.id);
    await expect(send.prepare(input)).rejects.toThrow('prepared');
    return send.execute({ memo: '  Lunch  ' });
  });
  await act(async () => old.fail(new Error('abandoned')));
  expect(executed.token.memo).toBe('Lunch');
  expect(result.current.operation).toEqual(executed.operation);
  expect(result.current).toMatchObject({ isLoading: false, pending: null, readError: null });
  expect(await manager.ops.send.listPrepared()).toEqual([prepared]);
});

// Pause outside the transaction so other observers can read the durable state.
function pauseTransaction(repo: MemoryRepositories, when: 'before' | 'after') {
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  const run = repo.withTransaction.bind(repo);
  vi.spyOn(repo, 'withTransaction').mockImplementationOnce(
    async (fn: Parameters<typeof run>[0]) => {
      if (when === 'before') {
        started.resolve();
        await release.promise;
      }
      const result = await run(fn);
      if (when === 'after') {
        started.resolve();
        await release.promise;
      }
      return result;
    },
  );
  return { started: started.promise, release: release.resolve, fail: release.reject };
}

it('keeps a mount-time prepare locked through StrictMode replay', async () => {
  const { wrapper, repo } = await fundedWallet();
  const gate = pauseTransaction(repo, 'before');
  let task: Promise<PreparedSendOperation> | undefined;
  const { result } = renderHook(
    () => {
      const send = useSendOperation();
      const { prepare } = send;
      useLayoutEffect(() => {
        task ??= prepare(input);
      }, [prepare]);
      return send;
    },
    { wrapper, reactStrictMode: true },
  );
  await gate.started;
  expect(result.current).toMatchObject({ pending: 'prepare', isLoading: false, readError: null });
  await expect(result.current.prepare(input)).rejects.toThrow('already in progress');
  const prepared = await act(async () => {
    gate.release();
    return task;
  });
  expect(result.current.operation).toEqual(prepared);
  expect(result.current.pending).toBeNull();
});

it.each(['during', 'after'] as const)(
  'executes from a prepared event when initial hydration returns %s execution (#640)',
  async (timing: 'during' | 'after') => {
    const { repo, manager, delayRead, wrapper, prepared } = await fundedWallet();
    const commit = pauseTransaction(repo, 'after');
    const preparation = manager.ops.send.prepare(input);
    await commit.started;
    const saved = (await manager.ops.send.listPrepared()).find((op) => op.id !== prepared.id)!;
    const initial = delayRead();
    const { result } = renderHook(() => useSendOperation(saved.id), {
      wrapper,
      reactStrictMode: true,
    });
    await initial.started;
    expect(result.current.isLoading).toBe(true);
    await act(async () => {
      commit.release();
      await preparation;
    });
    expect(result.current.operation).toEqual(saved);
    expect(result.current.isLoading).toBe(false);

    const gate = delayRead();
    let execution!: Promise<SendOperationExecuteResult>;
    act(() => {
      execution = result.current.execute({ memo: 'Lunch' });
    });
    await gate.started;
    if (timing === 'during') {
      await act(async () => initial.release());
      expect(result.current.pending).toBe('execute');
      expect(result.current.operation).toEqual(saved);
    }
    const executed = await act(async () => {
      gate.release();
      return execution;
    });
    if (timing === 'after') await act(async () => initial.release());
    expect(executed.token.memo).toBe('Lunch');
    expect(result.current.operation).toEqual(executed.operation);
    expect(result.current).toMatchObject({ pending: null, isLoading: false, readError: null });
  },
);

it('guards supplied and stored prepared Sends, unread IDs and missing or failed reads', async () => {
  const { wrapper, delayRead, prepared, manager } = await fundedWallet();
  const supplied = renderHook(() => useSendOperation(prepared), { wrapper });
  await act(async () => {
    await expect(supplied.result.current.prepare(input)).rejects.toThrow('prepared');
  });
  supplied.unmount();

  const read = delayRead();
  const { result, rerender } = renderHook((id: string) => useSendOperation(id), {
    initialProps: prepared.id,
    wrapper,
    reactStrictMode: true,
  });
  await read.started;
  expect(result.current).toMatchObject({
    operation: null,
    pending: null,
    isLoading: true,
    readError: null,
  });
  await act(async () => {
    await expect(result.current.prepare(input)).rejects.toThrow('reset');
    read.release();
  });
  expect(result.current.operation).toEqual(prepared);
  await act(async () => {
    await expect(result.current.prepare(input)).rejects.toThrow('prepared');
  });
  const failure = delayRead();
  rerender('unreadable');
  await failure.started;
  await act(async () => failure.fail('offline'));
  expect(result.current.readError).toEqual(new Error('offline'));
  await act(async () => {
    await expect(result.current.prepare(input)).rejects.toThrow('reset');
  });
  rerender('missing');
  await waitFor(() =>
    expect(result.current.readError?.message).toBe('Operation missing not found'),
  );
  expect(result.current.operation).toBeNull();
  expect(result.current.isLoading).toBe(false);
  await act(async () => {
    await expect(result.current.prepare(input)).rejects.toThrow('reset');
  });
  expect(await manager.ops.send.listPrepared()).toEqual([prepared]);
});

it('preserves the token when the fresh read fails and clears the shared error on a successful read', async () => {
  const { manager, wrapper, prepared, delayRead } = await fundedWallet();
  const first = renderHook(() => useSendOperation(prepared), { wrapper });
  const second = renderHook(() => useSendOperation(prepared), { wrapper });
  let fresh!: ReturnType<typeof delayRead>;
  const off = manager.on('send:pending', () => {
    fresh = delayRead();
  });
  const executed = await act(() => first.result.current.execute({ memo: 'Lunch' }));
  off();
  await fresh.started;
  expect(first.result.current.pending).toBeNull();
  expect(executed.token.memo).toBe('Lunch');
  const error = new Error('read interrupted');
  await act(async () => fresh.fail(error));
  for (const { result } of [first, second]) {
    expect(result.current.operation).toEqual(executed.operation);
    expect(result.current.readError).toBe(error);
    expect(result.current.isLoading).toBe(false);
  }
  await act(async () => {
    await expect(first.result.current.prepare(input)).rejects.toThrow('reset');
  });
  const peer = renderHook(() => useSendOperation(prepared.id), { wrapper });
  await waitFor(() => expect(first.result.current.readError).toBeNull());
  expect(second.result.current.readError).toBeNull();
  expect(peer.result.current.operation).toEqual(executed.operation);
  const next = await act(() => first.result.current.prepare(input));
  expect(first.result.current.operation).toEqual(next);
  expect(second.result.current.operation).toEqual(executed.operation);
});

it.each(['missing', 'failure'] as const)(
  'ignores a late %s after a lifecycle event and a superseding read',
  async (outcome: 'missing' | 'failure') => {
    const { prepared, get, wrapper } = await wallet();
    const stale = createDeferred<null>();
    get.mockReturnValueOnce(stale.promise);
    const first = renderHook(() => useSendOperation(prepared.id), {
      wrapper,
      reactStrictMode: true,
    });
    const second = renderHook(() => useSendOperation(prepared), { wrapper });
    const executed = await act(() => second.result.current.execute());
    await act(async () => {
      if (outcome === 'missing') stale.resolve(null);
      else stale.reject(new Error('obsolete'));
    });
    expect(first.result.current.operation).toEqual(executed.operation);
    expect(second.result.current.operation).toBe(first.result.current.operation);
    expect(first.result.current.readError).toBeNull();
    expect(second.result.current.readError).toBeNull();
  },
);

it('ignores a deferred read after unmount and loads the ID on the new StrictMode mount', async () => {
  const { wrapper, delayRead, prepared, manager } = await wallet();
  const initial = delayRead();
  const options = { wrapper, reactStrictMode: true };
  const old = renderHook(() => useSendOperation(prepared.id), options);
  await initial.started;
  old.unmount();
  const executed = await manager.ops.send.execute(prepared.id);
  const next = renderHook(() => useSendOperation(prepared.id), options);
  await waitFor(() => expect(next.result.current.operation).toEqual(executed.operation));
  await act(async () => initial.release());
  expect(next.result.current.operation).toEqual(executed.operation);
  expect(next.result.current.readError).toBeNull();
});

it.each(['retarget', 'keyed remount'] as const)(
  'keeps the new ID when a deferred read settles after a %s',
  async (change: 'retarget' | 'keyed remount') => {
    const { manager, wrapper, prepared, delayRead } = await fundedWallet();
    const next = await manager.ops.send.prepare(input);
    const initial = delayRead();
    function Observer({ id }: { id: string }) {
      const { operation, readError, isLoading } = useSendOperation(id);
      return <output>{isLoading ? 'loading' : (readError?.message ?? operation?.id)}</output>;
    }
    const page = (id: string) => <Observer key={change === 'retarget' ? 'fixed' : id} id={id} />;
    const view = render(page(prepared.id), { wrapper, reactStrictMode: true });
    await initial.started;
    expect(view.container.textContent).toBe('loading');
    view.rerender(page(next.id));
    await waitFor(() => expect(view.container.textContent).toBe(next.id));
    await act(async () => initial.release());
    expect(view.container.textContent).toBe(next.id);
  },
);

for (const action of ['prepare', 'execute'] as const) {
  for (const change of ['reset', 'retarget', 'replace Manager'] as const) {
    it.each(['resolve', 'reject'] as const)(
      `keeps ${action} locked through ${change} and delivers only the original outcome (%s)`,
      async (outcome: 'resolve' | 'reject') => {
        const a = await fundedWallet();
        const original =
          action === 'prepare'
            ? (await a.manager.ops.send.execute(a.prepared.id)).operation
            : a.prepared;
        const alternate = { ...a.prepared, id: 'alternate', state: 'rolled_back' as const };
        await a.repo.sendOperationRepository.create(alternate);
        const replacement = change === 'replace Manager' ? await wallet(4) : null;
        const provider = changingManager(a.manager);
        const { result, rerender } = renderHook((id: string) => useSendOperation(id), {
          ...provider,
          initialProps: original.id,
          reactStrictMode: true,
        });
        await waitFor(() => expect(result.current.operation).toEqual(original));
        const peer = renderHook(() => useSendOperation(original), { wrapper: a.wrapper });

        const gate = action === 'prepare' ? pauseTransaction(a.repo, 'before') : a.delayRead();
        let task!: Promise<PreparedSendOperation | SendOperationExecuteResult>;
        act(() => {
          task =
            action === 'prepare'
              ? result.current.prepare(input)
              : result.current.execute({ memo: 'Lunch' });
        });
        await gate.started;
        expect(result.current.pending).toBe(action);
        expect(peer.result.current.pending).toBeNull();

        if (replacement) {
          provider.switchTo(replacement.manager);
          rerender(original.id);
        } else if (change === 'retarget') {
          rerender(alternate.id);
        } else {
          act(() => result.current.reset());
        }
        const selected = replacement?.prepared ?? (change === 'retarget' ? alternate : null);
        await waitFor(() => expect(result.current.operation).toEqual(selected));
        await expect(result.current.prepare(input)).rejects.toThrow('already in progress');
        expect(result.current.pending).toBe(action);
        expect(result.current.isLoading).toBe(false);

        const error = new Error('storage interrupted');
        await act(async () => {
          if (outcome === 'reject') {
            gate.fail(error);
            await expect(task).rejects.toBe(error);
          } else {
            gate.release();
            const value = await task;
            if ('token' in value) {
              expect(value.token.memo).toBe('Lunch');
              expect(value.operation.id).toBe(original.id);
            } else {
              expect(value.state).toBe('prepared');
              expect(value.id).not.toBe(original.id);
            }
          }
        });
        expect(result.current.operation).toEqual(selected);
        expect(result.current).toMatchObject({ pending: null, readError: null, isLoading: false });
        expect(peer.result.current.operation?.state).toBe(
          action === 'execute' && outcome === 'resolve' ? 'pending' : original.state,
        );
      },
    );
  }
}

it('targets the newly rendered Send when a child starts an action in its layout effect', async () => {
  const { wrapper, manager, prepared } = await fundedWallet();
  const next = await manager.ops.send.prepare(input);
  let task: Promise<SendOperationExecuteResult> | undefined;
  function Confirm({ execute }: Pick<ReturnType<typeof useSendOperation>, 'execute'>) {
    useLayoutEffect(() => {
      task ??= execute();
    }, [execute]);
    return null;
  }
  function Screen({ selection }: { selection: PreparedSendOperation }) {
    const { operation, execute } = useSendOperation(selection);
    return operation?.id === next.id ? <Confirm execute={execute} /> : null;
  }

  const view = render(<Screen selection={prepared} />, { wrapper });
  view.rerender(<Screen selection={next} />);
  const result = await act(async () => task);
  expect(result?.operation.id).toBe(next.id);
  expect(await manager.ops.send.get(prepared.id)).toEqual(prepared);
});
