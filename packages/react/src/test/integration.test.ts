import type { Manager } from '@cashu/coco-core';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, expect, it } from 'vitest';
import { IndexedDbRepositories } from '../../../indexeddb/index.ts';
import { ManagerProvider, useSendOperation } from '../lib';
import { openSession } from './session';

const mintUrl = import.meta.env.VITE_MINT_URL;
const unit = import.meta.env.VITE_CUSTOM_UNIT || 'sat';
let manager: Manager;
let repo: IndexedDbRepositories;

afterEach(async () => {
  cleanup();
  await manager?.dispose();
  await repo?.db.delete();
});

it('reopens a pending Send in two StrictMode observers and follows its finalization', async () => {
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
  const sender = renderHook(() => useSendOperation(), options);
  const prepared = await act(() => sender.result.current.prepare({ mintUrl, amount: 20, unit }));
  sender.rerender();
  expect(sender.result.current.currentOperation?.id).toBe(prepared.id);

  await reopen();
  sender.rerender();
  expect(sender.result.current.currentOperation).toBeNull();
  expect(sender.result.current.status).toBe('idle');
  sender.unmount();

  const resumed = renderHook(() => useSendOperation(prepared.id), options);
  await waitFor(() => expect(resumed.result.current.currentOperation?.id).toBe(prepared.id));
  const refreshed = await act(() => resumed.result.current.refresh());
  expect(refreshed.state).toBe('prepared');
  const { token } = await act(() => resumed.result.current.execute());
  const original = manager.wallet.encodeToken(token);
  resumed.unmount();

  await reopen();
  const first = renderHook(() => useSendOperation(prepared.id), options);
  const second = renderHook(() => useSendOperation(prepared.id), options);
  await waitFor(() => expect(first.result.current.currentOperation?.state).toBe('pending'));
  const pending = first.result.current.currentOperation;
  if (pending?.state !== 'pending' || !pending.token)
    throw new Error('Missing persisted Send token');
  expect(manager.wallet.encodeToken(pending.token)).toBe(original);
  expect(second.result.current.currentOperation).toBe(pending);

  await manager.wallet.receive(pending.token);
  await act(() => manager.ops.send.finalize(prepared.id));
  expect(first.result.current.currentOperation?.state).toBe('finalized');
  expect(second.result.current.currentOperation).toBe(first.result.current.currentOperation);
});
