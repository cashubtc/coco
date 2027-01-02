import { MemoryRepositories, NetworkError, type InitReceiveOperation } from '@cashu/coco-core';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { fundedWallet, saveMeltQuote, saveMintQuote } from '../../test/fundedWallet';
import { interceptOperationReads } from '../../test/operationReads';
import { createHookWrapper } from '../../test/testUtils';
import { ManagerProvider } from '../providers/Manager';
import { useMeltOperation } from './useMeltOperation';
import { useMintOperation } from './useMintOperation';
import { useReceiveOperation } from './useReceiveOperation';
import { useSendOperation } from './useSendOperation';

afterEach(() => {
  vi.restoreAllMocks();
});

async function wallet(repo = new MemoryRepositories()) {
  const session = await fundedWallet(repo);
  return { ...session, wrapper: createHookWrapper(session.manager) };
}

async function receiveWallet() {
  const repo = new MemoryRepositories();
  const reads = interceptOperationReads(repo, 'receive');
  const session = await wallet(repo);
  const input = { ...session.proofs[0], secret: 'incoming' };
  const token = { mint: session.mintUrl, unit: 'sat', proofs: [input] };
  return { ...session, ...reads, token };
}

it('shows a committed rolling_back Send to both observers when reclaim rejects without an event', async () => {
  const { manager, mintUrl, wrapper } = await wallet();
  const prepared = await manager.ops.send.prepare({ mintUrl, amount: 8 });
  const { operation } = await manager.ops.send.execute(prepared.id);
  const sender = renderHook(() => useSendOperation(operation), { wrapper });
  const peer = renderHook(() => useSendOperation(operation), { wrapper });
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('mint offline'));

  await act(async () => {
    await expect(sender.result.current.reclaim()).rejects.toBeInstanceOf(NetworkError);
  });
  await waitFor(() => expect(peer.result.current.operation?.state).toBe('rolling_back'));
  expect(sender.result.current.operation).toBe(peer.result.current.operation);
  expect(sender.result.current.readError).toBeNull();
  expect(sender.result.current.actionError).toBeInstanceOf(NetworkError);
  expect(peer.result.current.actionError).toBeNull();
  expect(sender.result.current.pending).toBeNull();
});

it('keeps the successful Receive cancellation and its reason when the reread fails', async () => {
  const { manager, token, get, wrapper } = await receiveWallet();
  const operation = await manager.ops.receive.prepare({ token });
  const { result } = renderHook(() => useReceiveOperation(operation), { wrapper });
  const readError = new Error('read unavailable');
  manager.once('receive-op:rolled-back', () => {
    get.mockRejectedValueOnce(readError);
  });

  await act(async () => {
    await expect(result.current.cancel('changed my mind')).resolves.toBeUndefined();
  });
  await waitFor(() => expect(result.current.readError).toBe(readError));
  expect(result.current.actionError).toBeNull();
  expect(result.current.operation).toMatchObject({
    state: 'rolled_back',
    error: 'changed my mind',
  });
  expect(result.current.isLoading).toBe(false);
  await act(() => result.current.refresh());
  expect(result.current.readError).toBeNull();
});

it('keeps a command failure local and shares a separate follow-up read failure', async () => {
  const { manager, token, get, wrapper } = await receiveWallet();
  const operation = await manager.ops.receive.prepare({ token });
  const { result } = renderHook(() => useReceiveOperation(operation), { wrapper });
  const peer = renderHook(() => useReceiveOperation(operation), { wrapper });
  const commandError = new Error('cannot load Receive to cancel');
  const readError = new Error('cannot read after cancellation');
  get.mockRejectedValueOnce(commandError).mockRejectedValueOnce(readError);

  await act(async () => {
    await expect(result.current.cancel()).rejects.toBe(commandError);
  });
  await waitFor(() => expect(result.current.readError).toBe(readError));
  expect(result.current.actionError).toBe(commandError);
  expect(peer.result.current.readError).toBe(readError);
  expect(peer.result.current.actionError).toBeNull();
  expect(result.current.operation).toBe(operation);
  expect(result.current.pending).toBeNull();

  await act(() => peer.result.current.refresh());
  expect(result.current.readError).toBeNull();
  expect(result.current.actionError).toBe(commandError);
  await act(() => result.current.refresh());
  expect(result.current.actionError).toBeNull();
});

it('preserves a repository rejection even when it cannot be converted to text', async () => {
  const { manager, token, get, wrapper } = await receiveWallet();
  const operation = await manager.ops.receive.prepare({ token });
  const { result } = renderHook(() => useReceiveOperation(operation), { wrapper });
  const reason = { toString: null };
  get.mockRejectedValueOnce(reason).mockRejectedValueOnce(reason);

  await act(async () => {
    await expect(result.current.cancel()).rejects.toBe(reason);
  });
  await waitFor(() => expect(result.current.readError).toBeInstanceOf(Error));
  expect(result.current.actionError).toBeInstanceOf(Error);
  expect(result.current.operation).toBe(operation);
});

async function initReceive() {
  const original = await receiveWallet();
  const init: InitReceiveOperation = {
    id: 'legacy',
    state: 'init',
    mintUrl: original.mintUrl,
    inputProofs: original.token.proofs,
    amount: original.token.proofs[0].amount,
    unit: 'sat',
    createdAt: 1,
    updatedAt: 1,
  };
  // Insert after startup recovery, which would otherwise remove these legacy drafts.
  await original.repo.receiveOperationRepository.create(init);
  function delayConfirmation() {
    original.get.mockImplementationOnce(original.read); // Core's pre-cancel lookup.
    return original.delayRead();
  }
  return { original, init, delayConfirmation };
}

const deleted = { operation: null, isLoading: false, readError: null };

it.each(['succeeds', 'fails'])(
  'keeps a confirmed init Receive deletion when a competing reread %s',
  async (outcome: string) => {
    const { original, init, delayConfirmation } = await initReceive();
    const { wrapper, get, read } = original;
    const first = renderHook(() => useReceiveOperation(init), { wrapper });
    const peer = renderHook(() => useReceiveOperation(init), { wrapper });
    const confirmation = delayConfirmation();
    await act(() => first.result.current.cancel());
    await confirmation.started;
    const error = new Error('storage interrupted');
    if (outcome === 'fails') get.mockImplementationOnce(read).mockRejectedValueOnce(error);
    await act(async () => {
      await expect(peer.result.current.refresh()).rejects.toThrow('not found');
    });
    if (outcome === 'fails') expect(first.result.current.readError).toBe(error);
    else expect(first.result.current).toMatchObject(deleted);
    await act(async () => confirmation.release());
    for (const { result } of [first, peer]) expect(result.current).toMatchObject(deleted);
  },
);

it('confirms deletion on retry after the post-cancel read fails', async () => {
  const { original, init } = await initReceive();
  const { wrapper, get, read } = original;
  const first = renderHook(() => useReceiveOperation(init), { wrapper });
  const peer = renderHook(() => useReceiveOperation(init), { wrapper });
  const error = new Error('storage interrupted');
  get.mockImplementationOnce(read).mockRejectedValueOnce(error);
  await act(() => first.result.current.cancel());
  expect(peer.result.current).toMatchObject({ operation: init, readError: error });
  expect(await read(init.id)).toBeNull();
  await act(async () => {
    await expect(peer.result.current.refresh()).rejects.toThrow('not found');
  });
  for (const { result } of [first, peer]) expect(result.current).toMatchObject(deleted);
});

it('keeps a delayed refresh from restoring a deleted draft in a fresh ID observer', async () => {
  const { original, init } = await initReceive();
  const mount = () => renderHook(() => useReceiveOperation(init.id), { wrapper: original.wrapper });
  const first = mount();
  await waitFor(() => expect(first.result.current.operation).toMatchObject(init));
  const delayed = original.delayRead();
  let refresh!: ReturnType<typeof first.result.current.refresh>;
  act(() => {
    refresh = first.result.current.refresh();
  });
  await delayed.started;
  first.unmount();
  const next = mount();
  await waitFor(() => expect(next.result.current.operation).toMatchObject(init));
  await act(() => next.result.current.cancel());
  const reopened = mount();
  await waitFor(() => expect(reopened.result.current.readError?.message).toContain(init.id));
  await act(async () => {
    delayed.release();
    await expect(refresh).resolves.toMatchObject(init);
  });
  expect(next.result.current).toMatchObject(deleted);
  expect(reopened.result.current.operation).toBeNull();
  expect(reopened.result.current.readError?.message).toContain(init.id);
});

it.each(['alone', 'with a fresh ID observer'])(
  'reconciles an init Receive deleted while hidden when it reconnects %s',
  async (mode: string) => {
    const { original, init } = await initReceive();
    const { wrapper } = original;
    function Observer() {
      const { operation, readError } = useReceiveOperation(init);
      return <output>{readError?.message ?? operation?.state ?? 'empty'}</output>;
    }
    const observer = <Observer />;
    const page = (mode: 'visible' | 'hidden') => <Activity mode={mode}>{observer}</Activity>;
    const view = render(page('visible'), { wrapper });
    expect(view.container.textContent).toBe('init');
    view.rerender(page('hidden'));
    const peer = renderHook(() => useReceiveOperation(init), { wrapper });
    await act(() => peer.result.current.cancel());
    expect(peer.result.current).toMatchObject(deleted);
    const fresh =
      mode === 'alone' ? null : renderHook(() => useReceiveOperation(init.id), { wrapper });
    if (fresh)
      await waitFor(() => expect(fresh.result.current.readError?.message).toContain(init.id));
    await act(async () => view.rerender(page('visible')));
    expect(view.container.textContent).toBe('empty');
    if (fresh) expect(fresh.result.current.readError?.message).toContain(init.id);
  },
);

it('confirms an init Receive deletion after a slower refresh returns its stale record', async () => {
  const { original, init, delayConfirmation } = await initReceive();
  const first = renderHook(() => useReceiveOperation(init), { wrapper: original.wrapper });
  const peer = renderHook(() => useReceiveOperation(init), { wrapper: original.wrapper });
  const old = original.delayRead();
  let refresh!: ReturnType<typeof peer.result.current.refresh>;
  act(() => {
    refresh = peer.result.current.refresh();
  });
  await old.started;
  const confirmation = delayConfirmation();
  await act(() => first.result.current.cancel());
  await confirmation.started;
  await act(async () => {
    old.release();
    await expect(refresh).resolves.toMatchObject(init);
  });
  await act(async () => confirmation.release());
  for (const { result } of [first, peer]) expect(result.current).toMatchObject(deleted);
});

it('clears a deleted init Receive only for observers still on its original Manager', async () => {
  const { original, init, delayConfirmation } = await initReceive();
  const replacement = await wallet();
  await replacement.repo.receiveOperationRepository.create({ ...init, createdAt: 2 });
  const observers = renderHook(() => [useReceiveOperation(init), useReceiveOperation(init.id)], {
    wrapper: original.wrapper,
  });
  let manager = original.manager;
  const moving = renderHook(() => useReceiveOperation(init.id), {
    wrapper: ({ children }) => <ManagerProvider manager={manager}>{children}</ManagerProvider>,
  });
  await waitFor(() => expect(moving.result.current.operation?.createdAt).toBe(1));
  const confirmation = delayConfirmation();
  await act(async () => {
    await expect(moving.result.current.cancel()).resolves.toBeUndefined();
    await confirmation.started;
  });
  expect(moving.result.current.pending).toBeNull();
  manager = replacement.manager;
  moving.rerender();
  await waitFor(() => expect(moving.result.current.operation?.createdAt).toBe(2));
  await act(async () => confirmation.release());
  for (const observer of observers.result.current) expect(observer).toMatchObject(deleted);
  expect(moving.result.current.operation?.createdAt).toBe(2);
  const reopened = renderHook(() => useReceiveOperation(init.id), { wrapper: original.wrapper });
  await waitFor(() => expect(reopened.result.current.readError?.message).toContain(init.id));
  for (const observer of observers.result.current) expect(observer.readError).toBeNull();
});

it('returns the Mint payment check result even if the passive read fails', async () => {
  const repo = new MemoryRepositories();
  const { get } = interceptOperationReads(repo, 'mint');
  const { manager, mintUrl, wrapper } = await wallet(repo);
  const quote = await saveMintQuote(manager, mintUrl);
  const pending = await manager.ops.mint.prepare({ quote, amount: 8 });
  const { result } = renderHook(() => useMintOperation(pending), { wrapper });
  const readError = new Error('read unavailable');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    get.mockRejectedValueOnce(readError);
    return Response.json({
      quote: quote.quoteId,
      request: quote.request,
      amount: 8,
      unit: 'sat',
      expiry: quote.expiry,
      state: 'UNPAID',
    });
  });

  const check = await act(() => result.current.checkPayment());
  expect(check.category).toBe('waiting');
  await waitFor(() => expect(result.current.readError).toBe(readError));
  expect(result.current.actionError).toBeNull();
  expect(result.current.operation).toEqual(pending);
});

async function pendingMelt(outcome: 'PAID' | 'UNPAID') {
  const { repo, manager, mintUrl, wrapper } = await wallet();
  const quote = await saveMeltQuote(repo, mintUrl);
  const prepared = await manager.ops.melt.prepare({ quote });
  const response = { ...quote, amount: 8, fee_reserve: 0 };
  const settled =
    outcome === 'PAID'
      ? { ...response, state: outcome, change: [], payment_preimage: 'preimage' }
      : response;
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ ...response, state: 'PENDING' }))
    .mockResolvedValueOnce(Response.json(settled));
  const { result } = renderHook(() => useMeltOperation(prepared), { wrapper });
  const pending = await act(() => result.current.execute());
  expect(pending.state).toBe('pending');
  expect(result.current.operation).toEqual(pending);
  return { manager, result, pending };
}

it('forwards a Melt reclaim reason when a pending payment returns to UNPAID', async () => {
  const { manager, result, pending } = await pendingMelt('UNPAID');
  await act(() => result.current.reclaim('payment abandoned'));
  expect(await manager.ops.melt.get(pending.id)).toMatchObject({
    state: 'rolled_back',
    error: 'payment abandoned',
  });
  expect(result.current.operation?.state).toBe('rolled_back');
});

it('follows a pending Melt through a successful finalize and passive read', async () => {
  const { manager, result, pending } = await pendingMelt('PAID');
  const get = vi.spyOn(manager.ops.melt, 'get');
  await act(() => result.current.finalize());
  expect(get).toHaveBeenCalledWith(pending.id);
  expect(result.current.operation?.state).toBe('finalized');
  expect(result.current.readError).toBeNull();
});

it('publishes the Mint returned by finalize even when it has the same timestamp', async () => {
  const { manager, repo, mintUrl, wrapper } = await wallet();
  const quote = await saveMintQuote(manager, mintUrl);
  const pending = await manager.ops.mint.prepare({ quote, amount: 8 });
  const first = renderHook(() => useMintOperation(pending), { wrapper });
  const peer = renderHook(() => useMintOperation(pending), { wrapper });
  // Another session finished this Mint without an event on this Manager.
  await repo.mintOperationRepository.update({ ...pending, state: 'finalized' });
  const get = vi.spyOn(manager.ops.mint, 'get');
  const finalized = await act(() => first.result.current.finalize());
  expect(finalized.state).toBe('finalized');
  expect(first.result.current.operation).toBe(finalized);
  expect(peer.result.current.operation).toBe(finalized);
  expect(get).not.toHaveBeenCalled();
});

it('applies a Melt event at an equal timestamp without reading storage again', async () => {
  const { manager, repo, mintUrl, wrapper } = await wallet();
  const quote = await saveMeltQuote(repo, mintUrl);
  const prepared = await manager.ops.melt.prepare({ quote });
  const { result } = renderHook(() => useMeltOperation(prepared), { wrapper });
  const get = vi.spyOn(manager.ops.melt, 'get');
  vi.spyOn(Date, 'now').mockReturnValue(prepared.updatedAt);

  await act(() => manager.ops.melt.cancel(prepared.id, 'declined'));
  expect(result.current.operation).toMatchObject({
    state: 'rolled_back',
    updatedAt: prepared.updatedAt,
    error: 'declined',
  });
  expect(get).not.toHaveBeenCalled();
});

it('catches a Receive cancellation before the preparing observer subscribes', async () => {
  const { manager, wrapper, token } = await receiveWallet();
  const { result } = renderHook(() => useReceiveOperation(), { wrapper, reactStrictMode: true });
  await act(async () => {
    const incoming = await result.current.prepare({ token });
    await manager.ops.receive.cancel(incoming.id);
  });
  await waitFor(() => expect(result.current.operation?.state).toBe('rolled_back'));
});
