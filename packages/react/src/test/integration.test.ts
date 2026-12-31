import type { Manager } from '@cashu/coco-core';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { IndexedDbRepositories } from '../../../indexeddb/index.ts';
import { ManagerProvider, useSendOperation } from '../lib';
import { openSession } from './session';
import { createDeferred } from './testUtils';

const mintUrl = import.meta.env.VITE_MINT_URL;
const unit = import.meta.env.VITE_CUSTOM_UNIT || 'sat';
let manager: Manager;
let repo: IndexedDbRepositories;

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await manager?.dispose();
  await repo?.db.delete();
});

async function fundedSession() {
  const name = `react-send-${crypto.randomUUID()}`;
  const seed = crypto.getRandomValues(new Uint8Array(64));
  async function reopen() {
    await manager?.dispose();
    repo?.db.close();
    repo = new IndexedDbRepositories({ name });
    manager = await openSession(repo, seed);
  }

  await reopen();
  await manager.mint.addMint(mintUrl, { trusted: true });
  const quote = await manager.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 100, unit });
  const mint = await manager.ops.mint.prepare({ quote, amount: 100 });
  await expect.poll(async () => (await manager.quotes.mint.refresh(quote)).state).toBe('PAID');
  await manager.ops.mint.execute(mint.id);

  const options = {
    reactStrictMode: true,
    wrapper: ({ children }: { children: React.ReactNode }) =>
      createElement(ManagerProvider, { manager, children }),
  };
  return { options, reopen };
}

it('reopens a pending Send in two StrictMode observers and follows its finalization', async () => {
  const { options, reopen } = await fundedSession();
  const creator = renderHook(() => useSendOperation(), options);
  const prepared = await act(() =>
    creator.result.current.prepare({ mintUrl, amount: { amount: 20, unit } }),
  );
  // These list reads also wait behind the hook's passive reads before closing IndexedDB.
  const saved = await act(() => manager.ops.send.listPrepared());
  expect(saved.map((op) => op.id)).toEqual([prepared.id]);
  creator.unmount();

  await reopen();
  const sender = renderHook((id?: string) => useSendOperation(id), options);
  expect(sender.result.current).toMatchObject({
    operation: null,
    pending: null,
    readError: null,
    isLoading: false,
  });
  sender.rerender(prepared.id);
  await waitFor(() => expect(sender.result.current.operation?.id).toBe(prepared.id));
  const refreshed = await act(() => sender.result.current.refresh());
  expect(refreshed.state).toBe('prepared');
  const { token } = await act(() => sender.result.current.execute({ memo: 'Lunch' }));
  expect(token.memo).toBe('Lunch');
  expect(sender.result.current.pending).toBeNull();
  expect(sender.result.current.readError).toBeNull();
  const next = await act(() => sender.result.current.prepare({ mintUrl, amount: 10, unit }));
  expect(next.id).not.toBe(prepared.id);
  expect(sender.result.current.operation?.id).toBe(next.id);
  await act(() => sender.result.current.cancel());
  expect(sender.result.current.operation?.state).toBe('rolled_back');
  const outstanding = await act(() => manager.ops.send.listInFlight());
  expect(outstanding.map((op) => op.id)).toEqual([prepared.id]);
  const original = manager.wallet.encodeToken(token);
  sender.unmount();

  await reopen();
  const first = renderHook(() => useSendOperation(prepared.id), options);
  const second = renderHook(() => useSendOperation(prepared.id), options);
  await waitFor(() => expect(first.result.current.operation?.state).toBe('pending'));
  const pending = first.result.current.operation;
  if (pending?.state !== 'pending' || !pending.token)
    throw new Error('Missing persisted Send token');
  expect(manager.wallet.encodeToken(pending.token)).toBe(original);
  expect(second.result.current.operation).toBe(pending);

  await manager.wallet.receive(pending.token);
  await act(() => first.result.current.finalize());
  expect(first.result.current.operation?.state).toBe('finalized');
  expect(second.result.current.operation).toBe(first.result.current.operation);
  expect(await act(() => manager.ops.send.listInFlight())).toEqual([]);
});

it.each([false, true])(
  'observes an interrupted reclaim with an outstanding IndexedDB read (reread fails: %s)',
  async (fail: boolean) => {
    const { options } = await fundedSession();
    const prepared = await manager.ops.send.prepare({ mintUrl, amount: 20, unit });
    const { operation } = await manager.ops.send.execute(prepared.id);
    const storage = repo.sendOperationRepository;
    const read = storage.getById.bind(storage);
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    const get = vi.spyOn(storage, 'getById').mockImplementationOnce(async (id: string) => {
      const snapshot = await read(id);
      started.resolve();
      await release.promise;
      return snapshot;
    });
    const first = renderHook(() => useSendOperation(operation.id), options);
    await started.promise;
    const second = renderHook(() => useSendOperation(operation), options);
    expect(first.result.current.operation).toBe(operation);

    // Reclaim commits rolling_back without an event. Interrupt the submission and
    // the follow-up check so a fresh get() is the only way to see the change.
    const readError = new Error('storage unavailable');
    const fetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (request: RequestInfo | URL, init?: RequestInit) => {
        if (String(request).endsWith('/swap')) {
          if (fail) get.mockRejectedValueOnce(readError);
          throw new Error('reclaim interrupted');
        }
        if (String(request).endsWith('/checkstate')) throw new Error('cannot reconcile');
        return fetch(request, init);
      },
    );

    await act(async () => {
      await expect(second.result.current.reclaim()).rejects.toThrow('reclaim interrupted');
    });
    await waitFor(() => {
      expect(first.result.current.operation?.state).toBe(fail ? 'pending' : 'rolling_back');
      expect(first.result.current.readError).toBe(fail ? readError : null);
    });
    expect((await read(prepared.id))?.state).toBe('rolling_back');
    await act(async () => release.resolve());
    expect(first.result.current.operation?.state).toBe(fail ? 'pending' : 'rolling_back');
    expect(first.result.current.readError).toBe(fail ? readError : null);
    expect(second.result.current.operation).toBe(first.result.current.operation);
    expect(second.result.current.readError).toBe(first.result.current.readError);
    expect(second.result.current.pending).toBeNull();

    if (fail) {
      await act(() => first.result.current.refresh());
      await waitFor(() => expect(second.result.current.readError).toBeNull());
      expect(first.result.current.operation?.state).toBe('rolling_back');
      expect(second.result.current.operation).toBe(first.result.current.operation);
      expect(first.result.current.readError).toBeNull();
    }
  },
);
