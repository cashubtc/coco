import { MemoryRepositories, type PreparedSendOperation } from '@cashu/coco-core';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { Activity, startTransition, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { fundedWallet } from '../../test/fundedWallet';
import { interceptOperationReads } from '../../test/operationReads';
import { createDeferred, createHookWrapper } from '../../test/testUtils';
import { useSendOperation, type SendOperationExecuteResult } from '../index';

async function setup() {
  const repo = new MemoryRepositories();
  const trust = vi.fn(repo.mintRepository.isTrustedMint);
  repo.mintRepository = new Proxy(repo.mintRepository, {
    get: (target, key) => (key === 'isTrustedMint' ? trust : Reflect.get(target, key)),
  });
  const { read, get } = interceptOperationReads(repo, 'send');
  const { manager, mintUrl } = await fundedWallet(repo);
  const old = await manager.ops.send.prepare({ mintUrl, amount: 8 });
  const next = await manager.ops.send.prepare({ mintUrl, amount: 4 });
  const wrapper = createHookWrapper(manager);
  const mount = () =>
    renderHook((binding) => useSendOperation(binding), {
      initialProps: old,
      reactStrictMode: true,
      wrapper,
    });
  return { manager, mintUrl, old, next, wrapper, mount, trust, get, read };
}

const interleavings = [
  { change: 'reset', outcome: 'resolves' },
  { change: 'reset', outcome: 'rejects' },
  { change: 'retarget', outcome: 'resolves' },
  { change: 'retarget', outcome: 'rejects' },
] as const;

it.each(interleavings)(
  'preserves the next selection and its lock when prepare $outcome after $change',
  async ({ change, outcome }: (typeof interleavings)[number]) => {
    const { mintUrl, next, mount, trust, manager } = await setup();
    const { result, rerender } = mount();
    const first = createDeferred<boolean>();
    const second = createDeferred<boolean>();
    trust.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    let initial!: Promise<PreparedSendOperation>;
    act(() => {
      initial = result.current.prepare({ mintUrl, amount: 2 });
    });
    expect(result.current.pending).toBe('prepare');
    expect(result.current.isLoading).toBe(false);
    await expect(result.current.execute()).rejects.toThrow('already in progress');
    expect(result.current.actionError).toBeNull();

    if (change === 'reset') act(() => result.current.reset());
    else rerender(next);
    const selected = change === 'reset' ? null : next;
    expect(result.current.operation).toBe(selected);
    expect(result.current.pending).toBeNull();

    let replacement!: Promise<PreparedSendOperation>;
    act(() => {
      replacement = result.current.prepare({ mintUrl, amount: 1 });
    });
    await act(async () => {
      if (outcome === 'rejects') {
        const error = new Error('first preparation failed');
        first.reject(error);
        await expect(initial).rejects.toBe(error);
      } else {
        first.resolve(true);
        const prepared = await initial;
        expect(await manager.ops.send.get(prepared.id)).toEqual(prepared);
      }
    });
    expect(result.current.operation).toBe(selected);
    expect(result.current.pending).toBe('prepare');
    expect(result.current.readError).toBeNull();
    expect(result.current.actionError).toBeNull();
    await expect(result.current.prepare({ mintUrl, amount: 1 })).rejects.toThrow(
      'already in progress',
    );
    const prepared = await act(() => {
      second.resolve(true);
      return replacement;
    });
    expect(result.current.operation).toEqual(prepared);
    expect(result.current.pending).toBeNull();
  },
);

it.each(interleavings)(
  'settles execute for its original caller and observers when it $outcome after $change',
  async ({ change, outcome }: (typeof interleavings)[number]) => {
    const { mount, get, read, next, old } = await setup();
    const { result, rerender } = mount();
    const other = mount();
    const gate = createDeferred<void>();
    get.mockImplementationOnce(async (id: string) => {
      await gate.promise;
      return read(id);
    });
    let execution!: Promise<SendOperationExecuteResult>;
    act(() => {
      execution = result.current.execute({ memo: 'Lunch' });
    });
    expect(result.current.pending).toBe('execute');
    expect(other.result.current.pending).toBeNull();
    if (change === 'reset') act(() => result.current.reset());
    else rerender(next);
    expect(result.current.pending).toBeNull();
    await act(async () => {
      if (outcome === 'rejects') {
        const error = new Error('interrupted');
        gate.reject(error);
        await expect(execution).rejects.toBe(error);
      } else {
        gate.resolve();
        const { operation, token } = await execution;
        expect(operation.id).toBe(old.id);
        expect(token.memo).toBe('Lunch');
      }
    });
    expect(result.current.operation).toBe(change === 'reset' ? null : next);
    expect(result.current.readError).toBeNull();
    expect(result.current.actionError).toBeNull();
    expect(other.result.current.actionError).toBeNull();
    expect(other.result.current.operation?.state).toBe(
      outcome === 'rejects' ? 'prepared' : 'pending',
    );
  },
);

it('clears a failed prepare as soon as the unbound hook starts a retry', async () => {
  const { mintUrl, wrapper, trust } = await setup();
  const { result } = renderHook(() => useSendOperation(), { wrapper, reactStrictMode: true });
  const input = { mintUrl, amount: 2 };
  trust.mockRejectedValueOnce('offline');
  await act(async () => {
    await expect(result.current.prepare(input)).rejects.toBe('offline');
  });
  expect(result.current.actionError).toBeInstanceOf(Error);
  expect(result.current.actionError?.message).toBe('offline');
  expect(result.current).toMatchObject({ operation: null, pending: null, readError: null });

  const trusted = createDeferred<boolean>();
  trust.mockReturnValueOnce(trusted.promise);
  let retry!: Promise<PreparedSendOperation>;
  act(() => {
    retry = result.current.prepare(input);
  });
  expect(result.current).toMatchObject({ pending: 'prepare', actionError: null });
  const prepared = await act(() => {
    trusted.resolve(true);
    return retry;
  });
  expect(result.current).toMatchObject({ operation: prepared, pending: null, actionError: null });
});

it('keeps a failure across same-ID renders and clears it on a new ID or reset', async () => {
  const { mount, old, next, get } = await setup();
  const { result, rerender } = mount();
  const fail = async () => {
    const error = new Error('refresh interrupted');
    get.mockRejectedValueOnce(error);
    await act(async () => {
      await expect(result.current.refresh()).rejects.toBe(error);
    });
    expect(result.current.actionError).toBe(error);
    return error;
  };
  const first = await fail();
  rerender({ ...old });
  expect(result.current.actionError).toBe(first);
  rerender(next);
  expect(result.current.actionError).toBeNull();
  await fail();
  act(() => result.current.reset());
  expect(result.current).toMatchObject({ operation: null, pending: null, actionError: null });
});

it('keeps the newer error when an old command fails after returning to the same ID', async () => {
  const { mount, old, next, get } = await setup();
  const { result, rerender } = mount();
  const delayed = createDeferred<never>();
  get.mockReturnValueOnce(delayed.promise);
  let first!: Promise<SendOperationExecuteResult>;
  act(() => {
    first = result.current.execute();
  });
  rerender(next);
  rerender(old);
  const recent = new Error('latest failure');
  get.mockRejectedValueOnce(recent);
  await act(async () => {
    await expect(result.current.refresh()).rejects.toBe(recent);
  });
  const earlier = new Error('earlier failure');
  await act(async () => {
    delayed.reject(earlier);
    await expect(first).rejects.toBe(earlier);
  });
  expect(result.current.actionError).toBe(recent);
  expect(result.current.readError).toBeNull();
});

it('allows reset, prepare and execute before React commits the new selection', async () => {
  const { mintUrl, mount } = await setup();
  const { result } = mount();
  const { reset, prepare, execute } = result.current;
  const sent = await act(async () => {
    reset();
    const operation = await prepare({ mintUrl, amount: { amount: 2, unit: 'SAT' } });
    const sent = await execute({ memo: 'Lunch' });
    expect(sent.operation.id).toBe(operation.id);
    return sent;
  });
  expect(result.current.operation).toEqual(sent.operation);
  expect(result.current.pending).toBeNull();
});

it.each(['mount', 'reveal'])(
  'shows a prepare failure from a layout effect before subscription on %s',
  async (phase: string) => {
    const { mintUrl, trust, wrapper: Wrapper } = await setup();
    const error = new Error('mint lookup failed');
    trust.mockRejectedValueOnce(error);
    const rejected = createDeferred<unknown>();
    function Screen({ start }: { start: boolean }) {
      const { prepare, actionError } = useSendOperation();
      useLayoutEffect(() => {
        if (start) void prepare({ mintUrl, amount: 2 }).catch(rejected.resolve);
      }, [prepare, start]);
      return <output>{actionError?.message}</output>;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    const page = (mode: 'visible' | 'hidden', start = false) => (
      <Wrapper>
        <Activity mode={mode}>
          <Screen start={start} />
        </Activity>
      </Wrapper>
    );
    try {
      if (phase === 'reveal') {
        act(() => root.render(page('visible')));
        act(() => root.render(page('hidden')));
      }
      // A concurrent root lets the command settle before passive effects run.
      // Testing Library's render() flushes them together in act().
      root.render(page('visible', true));
      await expect(rejected.promise).resolves.toBe(error);
      await waitFor(() => expect(container.textContent).toBe(error.message), { container });
    } finally {
      root.unmount();
    }
  },
);

it('targets the new binding from a child layout effect before the parent effect runs', async () => {
  const { manager, wrapper, old, next } = await setup();
  let cancellation!: Promise<void>;
  function Cancel({ cancel }: { cancel: () => Promise<void> }) {
    useLayoutEffect(() => {
      cancellation = cancel();
    }, [cancel]);
    return null;
  }
  function Screen({ send }: { send: PreparedSendOperation }) {
    const { cancel } = useSendOperation(send);
    return send.id === next.id ? <Cancel cancel={cancel} /> : null;
  }
  const screen = render(<Screen send={old} />, { wrapper });
  screen.rerender(<Screen send={next} />);
  await act(() => cancellation);
  expect((await manager.ops.send.get(old.id))?.state).toBe('prepared');
  expect((await manager.ops.send.get(next.id))?.state).toBe('rolled_back');
});

it('discards the pending prepare when the binding changes away and back to the same ID', async () => {
  const { mintUrl, mount, trust, old, next } = await setup();
  const { result, rerender } = mount();
  const gate = createDeferred<boolean>();
  trust.mockReturnValueOnce(gate.promise);
  let preparation!: Promise<PreparedSendOperation>;
  act(() => {
    preparation = result.current.prepare({ mintUrl, amount: 2 });
  });
  rerender(next);
  rerender(old);
  expect(result.current.pending).toBeNull();
  const prepared = await act(() => {
    gate.resolve(true);
    return preparation;
  });
  expect(prepared.id).not.toBe(old.id);
  expect(result.current.operation).toBe(old);
  expect(result.current.pending).toBeNull();
});

it('lets prepare select a new Send after an initially missing ID', async () => {
  const { mintUrl, wrapper } = await setup();
  const { result } = renderHook(() => useSendOperation('missing'), {
    wrapper,
    reactStrictMode: true,
  });
  await waitFor(() => expect(result.current.readError?.message).toContain('missing'));
  await act(async () => {
    await expect(result.current.execute()).rejects.toThrow('No current operation');
  });
  expect(result.current.actionError?.message).toContain('No current operation');
  expect(result.current.readError?.message).toContain('missing');
  const prepared = await act(() => result.current.prepare({ mintUrl, amount: 2 }));
  expect(result.current.operation).toBe(prepared);
  expect(result.current.readError).toBeNull();
  expect(result.current.actionError).toBeNull();
});

it.each(['alone', 'with a peer'])(
  'keeps the new command lock after a queued transition %s',
  async (mode: string) => {
    const { old, next, wrapper, get, read } = await setup();
    if (mode === 'with a peer') renderHook(() => useSendOperation(next), { wrapper });
    const gate = createDeferred<void>();
    let block = true;
    get.mockImplementation(async (id: string) => {
      if (block && id === next.id) {
        block = false;
        await gate.promise;
      }
      return read(id);
    });
    let cancel: Promise<void> | undefined;
    const { result } = renderHook(
      () => {
        const [bound, setBound] = useState(old);
        const send = useSendOperation(bound);
        const { cancel: cancelSend } = send;
        useLayoutEffect(() => {
          if (bound === next) cancel ??= cancelSend();
        }, [bound, cancelSend]);
        return { send, setBound };
      },
      { wrapper },
    );
    let refresh!: ReturnType<typeof result.current.send.refresh>;
    act(() => {
      startTransition(() => {
        refresh = result.current.send.refresh();
      });
      result.current.setBound(next);
    });
    expect(result.current.send.pending).toBe('cancel');
    await act(async () => {
      await expect(result.current.send.refresh()).rejects.toThrow('already in progress');
      gate.resolve();
      await Promise.all([refresh, cancel]);
    });
    expect(result.current.send.operation?.state).toBe('rolled_back');
    expect(result.current.send.pending).toBeNull();
  },
);
