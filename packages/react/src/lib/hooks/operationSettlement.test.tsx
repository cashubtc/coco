import { MemoryRepositories, NetworkError, type InitReceiveOperation } from '@cashu/coco-core';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { fundedWallet, saveMeltQuote, saveMintQuote } from '../../test/fundedWallet';
import { interceptOperationReads } from '../../test/operationReads';
import { createDeferred, createHookWrapper } from '../../test/testUtils';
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
  const { read, get } = interceptOperationReads(repo, 'receive');
  const session = await wallet(repo);
  const input = { ...session.proofs[0], secret: 'incoming' };
  const token = { mint: session.mintUrl, unit: 'sat', proofs: [input] };
  return { ...session, get, read, token };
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
  expect(result.current.operation).toMatchObject({
    state: 'rolled_back',
    error: 'changed my mind',
  });
  expect(result.current.isLoading).toBe(false);
  await act(() => result.current.refresh());
  expect(result.current.readError).toBeNull();
});

it('rejects with the original error and keeps the last record if the follow-up read also fails', async () => {
  const { manager, token, get, wrapper } = await receiveWallet();
  const operation = await manager.ops.receive.prepare({ token });
  const { result } = renderHook(() => useReceiveOperation(operation), { wrapper });
  const commandError = new Error('cannot load Receive to cancel');
  const readError = new Error('cannot read after cancellation');
  get.mockRejectedValueOnce(commandError).mockRejectedValueOnce(readError);

  await act(async () => {
    await expect(result.current.cancel()).rejects.toBe(commandError);
  });
  await waitFor(() => expect(result.current.readError).toBe(readError));
  expect(result.current.operation).toBe(operation);
  expect(result.current.pending).toBeNull();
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
  return { original, init };
}

it('keeps a confirmed init Receive deletion when another command races its reread', async () => {
  const { original, init } = await initReceive();
  const first = renderHook(() => useReceiveOperation(init), { wrapper: original.wrapper });
  const peer = renderHook(() => useReceiveOperation(init), { wrapper: original.wrapper });
  const pending = createDeferred<void>();
  original.get.mockImplementation(async (id: string) => {
    const record = await original.read(id);
    if (!record) await pending.promise;
    return record;
  });
  await act(() => first.result.current.cancel());
  original.get.mockImplementation(original.read);
  await act(async () => {
    await expect(peer.result.current.refresh()).rejects.toThrow('not found');
    pending.resolve();
  });
  for (const { result } of [first, peer]) {
    expect(result.current).toMatchObject({ operation: null, isLoading: false, readError: null });
  }
});

it('clears a deleted init Receive only for observers still on its original Manager', async () => {
  const { original, init } = await initReceive();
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
  const missing = createDeferred<void>();
  const release = createDeferred<void>();
  original.get.mockImplementation(async (id: string) => {
    const record = await original.read(id);
    if (!record) {
      missing.resolve();
      await release.promise;
    }
    return record;
  });
  await act(async () => {
    await expect(moving.result.current.cancel()).resolves.toBeUndefined();
    await missing.promise;
  });
  expect(moving.result.current.pending).toBeNull();
  manager = replacement.manager;
  moving.rerender();
  await waitFor(() => expect(moving.result.current.operation?.createdAt).toBe(2));
  await act(async () => release.resolve());
  for (const observer of observers.result.current) {
    expect(observer.operation).toBeNull();
    expect(observer.readError).toBeNull();
    expect(observer.isLoading).toBe(false);
  }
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

it('confirms an init Receive deletion after a slower refresh returns its stale record', async () => {
  const { original, init } = await initReceive();
  const first = renderHook(() => useReceiveOperation(init), { wrapper: original.wrapper });
  const peer = renderHook(() => useReceiveOperation(init), { wrapper: original.wrapper });
  const old = createDeferred<void>();
  const deleted = createDeferred<void>();
  original.get
    .mockImplementationOnce(async (id: string) => {
      const record = await original.read(id);
      await old.promise;
      return record;
    })
    .mockImplementation(async (id: string) => {
      const record = await original.read(id);
      if (!record) await deleted.promise;
      return record;
    });
  let refresh!: ReturnType<typeof peer.result.current.refresh>;
  act(() => {
    refresh = peer.result.current.refresh();
  });
  await act(() => first.result.current.cancel());
  await act(async () => {
    old.resolve();
    await refresh;
  });
  await act(async () => deleted.resolve());
  for (const { result } of [first, peer]) {
    expect(result.current).toMatchObject({ operation: null, isLoading: false, readError: null });
  }
});
