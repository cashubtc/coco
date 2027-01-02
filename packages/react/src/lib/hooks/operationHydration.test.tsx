import { MemoryRepositories } from '@cashu/coco-core';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fundedWallet, saveMeltQuote, saveMintQuote } from '../../test/fundedWallet';
import { interceptOperationReads } from '../../test/operationReads';
import { createHookWrapper } from '../../test/testUtils';
import {
  useMeltOperation,
  useMintOperation,
  useReceiveOperation,
  useSendOperation,
} from '../index';

const hooks = {
  send: useSendOperation,
  receive: useReceiveOperation,
  mint: useMintOperation,
  melt: useMeltOperation,
};
type Kind = keyof typeof hooks;

async function prepare(kind: Kind, wallet: Awaited<ReturnType<typeof fundedWallet>>, name: string) {
  const { manager, repo, mintUrl, proofs } = wallet;
  switch (kind) {
    case 'send':
      return manager.ops.send.prepare({ mintUrl, amount: 8 });
    case 'receive':
      return manager.ops.receive.prepare({
        token: { mint: mintUrl, unit: 'sat', proofs: [{ ...proofs[0], secret: name }] },
      });
    case 'mint':
      return manager.ops.mint.prepare({
        quote: await saveMintQuote(manager, mintUrl, name),
        amount: 8,
      });
    case 'melt':
      return manager.ops.melt.prepare({ quote: await saveMeltQuote(repo, mintUrl, name) });
  }
}

async function setup<K extends Kind>(kind: K) {
  const repo = new MemoryRepositories();
  const { get, delayRead } = interceptOperationReads(repo, kind);
  const wallet = await fundedWallet(repo, [8, 8]);
  const stored = await prepare(kind, wallet, 'first');

  get.mockClear();
  const gate = delayRead();

  const useOperation = hooks[kind];
  const mount = (initialProps: string | null = stored.id) =>
    renderHook((id: string | null) => useOperation(id), {
      initialProps,
      wrapper: createHookWrapper(wallet.manager),
      reactStrictMode: true,
    });
  return { mount, stored, get, gate, wallet };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(Object.keys(hooks) as Kind[])('%s hydration under root StrictMode', (kind: Kind) => {
  it('shares one deferred read and one snapshot across replays and observers', async () => {
    const { mount, gate, stored, get } = await setup(kind);
    const first = mount();
    const second = mount();
    await gate.started;
    for (const { result } of [first, second]) {
      expect(result.current).toMatchObject({
        operation: null,
        isLoading: true,
        pending: null,
        readError: null,
        actionError: null,
      });
    }
    await act(async () => gate.release());
    expect(first.result.current.operation).toEqual(stored);
    expect(second.result.current.operation).toBe(first.result.current.operation);
    expect(first.result.current.isLoading).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);

    // Mounting another observer onto an already-loaded live entry reuses its snapshot.
    const late = mount();
    expect(late.result.current.operation).toBe(first.result.current.operation);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'failed'])(
    'reports a %s read and clears the error on retarget',
    async (failure: string) => {
      const { mount, gate, stored } = await setup(kind);
      const { result, rerender } = mount('absent');
      await gate.started;
      await act(async () => (failure === 'missing' ? gate.release() : gate.reject('offline')));
      expect(result.current).toMatchObject({ operation: null, isLoading: false, pending: null });
      expect(result.current.readError).toBeInstanceOf(Error);
      expect(result.current.actionError).toBeNull();
      expect(result.current.readError?.message).toContain(
        failure === 'missing' ? 'absent' : 'offline',
      );

      rerender(stored.id);
      expect(result.current.readError).toBeNull();
      await waitFor(() => expect(result.current.operation).toEqual(stored));
    },
  );

  it('keeps reset local while a peer waits for the same read', async () => {
    const { mount, gate, stored } = await setup(kind);
    const first = mount();
    const peer = mount();
    await gate.started;
    act(() => first.result.current.reset());
    first.rerender(stored.id);
    await act(async () => gate.release());
    expect(first.result.current).toMatchObject({
      operation: null,
      isLoading: false,
      readError: null,
    });
    expect(peer.result.current.operation).toEqual(stored);
  });

  it('retargets immediately, ignores the old read and clears a loaded binding on null', async () => {
    const { mount, gate, stored, wallet } = await setup(kind);
    const { result, rerender } = mount();
    await gate.started;
    const next = await act(() => prepare(kind, wallet, 'second'));
    // Preparing another ID publishes a real lifecycle event on this Manager.
    expect(result.current).toMatchObject({ operation: null, isLoading: true });
    rerender(next.id);
    await waitFor(() => expect(result.current.operation).toEqual(next));
    await act(async () => gate.release());
    const latest = result.current.operation;
    expect(latest).toEqual(next);
    rerender(next.id);
    expect(result.current.operation).toBe(latest);
    rerender(stored.id);
    expect(result.current).toMatchObject({ operation: null, isLoading: true, readError: null });
    rerender(null);
    expect(result.current).toMatchObject({ operation: null, isLoading: false, readError: null });
  });

  it('starts fresh after the last observer unmounts, even for the same ID', async () => {
    const { mount, gate, stored } = await setup(kind);
    const first = mount();
    await gate.started;
    first.unmount();
    const { result } = mount();
    await waitFor(() => expect(result.current.operation).toEqual(stored));
    await act(async () => gate.reject(new Error('abandoned read')));
    expect(result.current.readError).toBeNull();
    expect(result.current.operation).toEqual(stored);
  });
});

it('shares a Receive event immediately and ignores the older hydration snapshot', async () => {
  const { mount, gate, get, stored, wallet } = await setup('receive');
  // Count reads after the commit, excluding core's own pre-cancel lookup.
  wallet.manager.once('receive-op:rolled-back', () => {
    get.mockClear();
  });
  const { result } = mount();
  const peer = mount();
  await gate.started;
  await act(() => wallet.manager.ops.receive.cancel(stored.id));
  expect(result.current.operation?.state).toBe('rolled_back');
  expect(peer.result.current.operation).toBe(result.current.operation);
  expect(result.current.isLoading).toBe(false);
  expect(get).not.toHaveBeenCalled();
  await act(async () => gate.release());
  expect(result.current.operation?.state).toBe('rolled_back');
});

it('keeps a same-millisecond Melt event over a delayed hydration snapshot', async () => {
  const { mount, gate, stored, wallet } = await setup('melt');
  const { result } = mount();
  await gate.started;
  vi.spyOn(Date, 'now').mockReturnValue(stored.updatedAt);
  await act(() => wallet.manager.ops.melt.cancel(stored.id));
  expect(result.current.operation?.state).toBe('rolled_back');
  expect(result.current.operation?.updatedAt).toBe(stored.updatedAt);
  await act(async () => gate.release());
  expect(result.current.operation?.state).toBe('rolled_back');
});
