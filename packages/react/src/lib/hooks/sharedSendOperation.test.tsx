import {
  Amount,
  MemoryRepositories,
  type Manager,
  type PreparedSendOperation,
} from '@cashu/coco-core';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { Activity, useLayoutEffect, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { openSession } from '../../test/session';
import { interceptOperationReads } from '../../test/operationReads';
import { createDeferred, createHookWrapper } from '../../test/testUtils';
import { ManagerCtx } from '../contexts/ManagerContext';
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
  const { get, delayRead } = interceptOperationReads(repo, 'send');
  const seed = crypto.getRandomValues(new Uint8Array(64));
  async function startSession() {
    const manager = await openSession(repo, seed);
    managers.push(manager);
    return manager;
  }
  const manager = await startSession();
  get.mockClear();

  return { manager, startSession, prepared, get, delayRead, wrapper: createHookWrapper(manager) };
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

it('resumes a persisted Send by ID when returning to the original Manager', async () => {
  const { startSession, manager, prepared } = await wallet();
  const other = await startSession();
  const provider = changingManager(manager);
  const { result, rerender } = renderHook(() => useSendOperation(prepared.id), provider);
  await waitFor(() => expect(result.current.operation).toEqual(prepared));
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

it('starts with an independent action lock and keeps a late result on the original Manager', async () => {
  const a = await wallet();
  const b = await wallet(4);
  const provider = changingManager(a.manager);
  const { result, rerender } = renderHook(() => useSendOperation(a.prepared.id), provider);
  await waitFor(() => expect(result.current.operation).toEqual(a.prepared));
  const other = renderHook(() => useSendOperation(a.prepared), { wrapper: a.wrapper });
  const read = a.delayRead();
  let execution!: Promise<SendOperationExecuteResult>;
  act(() => {
    execution = result.current.execute();
  });
  await read.started;
  rerender();
  expect(result.current.pending).toBe('execute');
  expect(result.current.isLoading).toBe(false);
  await expect(result.current.cancel()).rejects.toThrow('Operation already in progress');

  provider.switchTo(b.manager);
  rerender();
  await waitFor(() => expect(result.current.operation).toEqual(b.prepared));
  expect(result.current.isLoading).toBe(false);
  await act(() => result.current.cancel());
  expect(result.current.operation?.state).toBe('rolled_back');

  const completed = await act(async () => {
    read.release();
    return execution;
  });
  expect(completed.operation.state).toBe('pending');
  expect(other.result.current.operation?.state).toBe('pending');
  expect(result.current.operation?.state).toBe('rolled_back');
  expect(result.current.pending).toBeNull();
  expect(result.current.readError).toBeNull();
});

it('clears the previous token while the replacement Manager loads the same ID', async () => {
  const a = await wallet();
  const b = await wallet(4);
  const provider = changingManager(a.manager);
  const { result, rerender } = renderHook(() => useSendOperation(a.prepared.id), provider);
  await waitFor(() => expect(result.current.operation).toEqual(a.prepared));
  const executed = await act(() => result.current.execute());
  expect(result.current.operation).toMatchObject({ state: 'pending', token: executed.token });

  const read = b.delayRead();
  provider.switchTo(b.manager);
  rerender();
  await read.started;
  expect(result.current.operation).toBeNull();
  expect(result.current.pending).toBeNull();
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
  expect(result.current.pending).toBeNull();
  expect(result.current.operation?.state).toBe('pending');
  expect(first.result.current.operation).toBe(result.current.operation);
  expect(first.result.current.pending).toBeNull();
});

it('recovers all ID observers when a later read succeeds after a shared failure', async () => {
  const { get, prepared, wrapper } = await wallet();
  const unavailable = new Error('Storage unavailable');
  get.mockRejectedValueOnce(unavailable);
  const mount = () => renderHook(() => useSendOperation(prepared.id), { wrapper });
  const first = mount();
  const second = mount();
  await waitFor(() => expect(first.result.current.readError).toBe(unavailable));
  expect(second.result.current.readError).toBe(unavailable);
  expect(get).toHaveBeenCalledOnce();

  const reopened = mount();
  await waitFor(() => expect(reopened.result.current.operation).toEqual(prepared));
  for (const { result } of [first, second]) {
    expect(result.current.readError).toBeNull();
    expect(result.current.operation).toBe(reopened.result.current.operation);
  }
});

it('keeps an event that arrives before the initial read fails', async () => {
  const { get, manager, prepared, wrapper } = await wallet();
  const blocked = createDeferred<never>();
  get.mockReturnValueOnce(blocked.promise);
  const { result } = renderHook(() => useSendOperation(prepared.id), { wrapper });
  const { operation } = await act(() => manager.ops.send.execute(prepared.id));
  await act(async () => blocked.reject(new Error('Delayed read failed')));
  expect(result.current.operation).toEqual(operation);
  expect(result.current.readError).toBeNull();
  expect(result.current.isLoading).toBe(false);
});

it.each(['an object', 'a loading ID'])(
  'reconciles %s after the only observer missed an event while hidden',
  async (source: string) => {
    const { manager, prepared, wrapper, delayRead } = await wallet();
    const gate = source === 'a loading ID' ? delayRead() : undefined;
    function Observer() {
      const { operation } = useSendOperation(gate ? prepared.id : prepared);
      return <output>{operation?.state}</output>;
    }
    const page = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Observer />
      </Activity>
    );
    const view = render(page('visible'), { wrapper });
    if (gate) await gate.started;
    view.rerender(page('hidden'));
    await act(() => manager.ops.send.execute(prepared.id));
    view.rerender(page('visible'));
    if (gate) await act(async () => gate.release());
    await waitFor(() => expect(view.container.textContent).toBe('pending'));
  },
);

it.each(['ID', 'record'])(
  'rechecks a Send %s when a passive read started while hidden',
  async (binding: string) => {
    const { manager, wrapper, prepared, delayRead } = await wallet();
    let refresh!: ReturnType<typeof useSendOperation>['refresh'];
    function Observer() {
      const send = useSendOperation(binding === 'ID' ? prepared.id : prepared);
      refresh = send.refresh;
      return (
        <output>
          {send.actionError?.message ?? send.readError?.message ?? send.operation?.state}
        </output>
      );
    }
    const page = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Observer />
      </Activity>
    );
    const view = render(page('visible'), { wrapper });
    await waitFor(() => expect(view.container.textContent).toBe('prepared'));
    const command = delayRead();
    const passive = delayRead();
    let result!: ReturnType<typeof refresh>;
    act(() => {
      result = refresh();
    });
    await command.started;
    view.rerender(page('hidden'));
    const error = new Error('storage interrupted');
    await act(async () => {
      command.reject(error);
      await expect(result).rejects.toBe(error);
      await passive.started;
    });
    await act(() => manager.ops.send.execute(prepared.id));
    view.rerender(page('visible'));
    await act(async () => passive.release());
    expect(view.container.textContent).toBe('pending');
  },
);

it('isolates stores even when a custom context provider replaces its Manager in place', async () => {
  const a = await wallet();
  const b = await wallet(4);
  let manager = a.manager;
  const { result, rerender } = renderHook(() => useSendOperation(a.prepared.id), {
    wrapper: ({ children }) => (
      <ManagerCtx.Provider
        value={{ manager, ready: true, error: null, waitUntilReady: async () => manager }}
      >
        {children}
      </ManagerCtx.Provider>
    ),
  });
  await waitFor(() => expect(result.current.operation).toEqual(a.prepared));
  manager = b.manager;
  rerender();
  await waitFor(() => expect(result.current.operation).toEqual(b.prepared));
  await act(() => a.manager.ops.send.execute(a.prepared.id));
  expect(result.current.operation).toEqual(b.prepared);
});

it('reconciles when a hidden object observer reconnects onto a failed shared entry', async () => {
  const { startSession, get, prepared, wrapper } = await wallet();
  function Observer() {
    const { operation, readError } = useSendOperation(prepared);
    return <output>{readError?.message ?? operation?.state}</output>;
  }
  const observer = <Observer />;
  const page = (mode: 'visible' | 'hidden') => <Activity mode={mode}>{observer}</Activity>;
  const view = render(page('visible'), { wrapper });
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  expect(view.container.textContent).toBe('prepared');

  view.rerender(page('hidden'));
  const writer = await startSession();
  await writer.ops.send.execute(prepared.id);

  const unavailable = new Error('Storage temporarily offline');
  get.mockRejectedValueOnce(unavailable);
  const peer = renderHook(() => useSendOperation(prepared.id), { wrapper });
  await waitFor(() => expect(peer.result.current.readError).toBe(unavailable));

  view.rerender(page('visible'));
  await waitFor(() => expect(view.container.textContent).toBe('pending'));
  expect(peer.result.current.operation?.state).toBe('pending');
  expect(peer.result.current.readError).toBeNull();
});

it('syncs a non-rerendering hidden observer when a peer advances the shared entry', async () => {
  const { manager, prepared, wrapper } = await wallet();
  function Observer() {
    const { operation } = useSendOperation(prepared);
    return <output>{operation?.state}</output>;
  }
  const observer = <Observer />;
  const page = (mode: 'visible' | 'hidden') => <Activity mode={mode}>{observer}</Activity>;
  const view = render(page('visible'), { wrapper });
  const peer = renderHook(() => useSendOperation(prepared), { wrapper });
  expect(view.container.textContent).toBe('prepared');

  view.rerender(page('hidden'));
  await act(() => manager.ops.send.execute(prepared.id));
  expect(peer.result.current.operation?.state).toBe('pending');

  view.rerender(page('visible'));
  expect(view.container.textContent).toBe('pending');
});
