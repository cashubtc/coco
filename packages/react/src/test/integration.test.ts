import type { Manager } from '@cashu/coco-core';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { IndexedDbRepositories } from '../../../indexeddb/index.ts';
import {
  ManagerProvider,
  useMeltOperation,
  useMintOperation,
  useReceiveOperation,
  useSendOperation,
} from '../lib';
import { openSession } from './session';

const mintUrl = import.meta.env.VITE_MINT_URL;
const unit = import.meta.env.VITE_CUSTOM_UNIT || 'sat';
let manager: Manager;
let repo: IndexedDbRepositories;
let seed: Uint8Array;

beforeEach(async () => {
  seed = crypto.getRandomValues(new Uint8Array(64));
  repo = new IndexedDbRepositories({ name: `react-ops-${crypto.randomUUID()}` });
  manager = await openSession(repo, seed);
  await manager.mint.addMint(mintUrl, { trusted: true });
});

afterEach(async () => {
  cleanup();
  await manager?.dispose();
  // Commands can settle before their passive reads. A Wallet transaction
  // waits for outstanding IndexedDB reads before we delete the database.
  if (repo?.db.isOpen()) await repo.withTransaction(async () => {});
  await repo?.db.delete();
});

async function reopen() {
  await manager.dispose();
  repo.db.close();
  repo = new IndexedDbRepositories({ name: repo.db.name });
  manager = await openSession(repo, seed);
}

const strictMode = {
  reactStrictMode: true,
  wrapper: ({ children }: { children: ReactNode }) =>
    createElement(ManagerProvider, { manager, children }),
};

async function prepareMint() {
  const mint = renderHook(() => useMintOperation(), strictMode);
  const quote = await manager.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 100, unit });
  const pending = await act(() => mint.result.current.prepare({ quote, amount: 100 }));
  expect(mint.result.current.operation?.state).toBe('pending');
  await expect.poll(async () => (await manager.quotes.mint.refresh(quote)).state).toBe('PAID');
  return { mint, pending };
}

it('reopens a pending Send in two StrictMode observers and follows its finalization', async () => {
  const { mint } = await prepareMint();
  const payment = await act(() => mint.result.current.checkPayment());
  expect(payment.category).toBe('ready');
  expect(mint.result.current.operation?.state).toBe('finalized');
  mint.unmount();

  const sender = renderHook(() => useSendOperation(), strictMode);
  const prepared = await act(() => sender.result.current.prepare({ mintUrl, amount: 20, unit }));
  sender.rerender();
  expect(sender.result.current.operation?.id).toBe(prepared.id);

  await reopen();
  sender.rerender();
  expect(sender.result.current).toMatchObject({
    operation: null,
    pending: null,
    isLoading: false,
    readError: null,
    actionError: null,
  });
  sender.unmount();

  const resumed = renderHook(() => useSendOperation(prepared.id), strictMode);
  await waitFor(() => expect(resumed.result.current.operation?.state).toBe('prepared'));
  const refreshed = await act(() => resumed.result.current.refresh());
  expect(refreshed.id).toBe(prepared.id);
  const memo = 'Lunch';
  const { token } = await act(() => resumed.result.current.execute({ memo }));
  expect(token.memo).toBe(memo);
  const original = manager.wallet.encodeToken(token);
  resumed.unmount();

  await reopen();
  const first = renderHook(() => useSendOperation(prepared.id), strictMode);
  const second = renderHook(() => useSendOperation(prepared.id), strictMode);
  await waitFor(() => expect(first.result.current.operation?.state).toBe('pending'));
  const pending = first.result.current.operation;
  if (pending?.state !== 'pending' || !pending.token)
    throw new Error('Missing persisted Send token');
  expect(pending.token.memo).toBe(memo);
  expect(manager.wallet.encodeToken(pending.token)).toBe(original);
  expect(second.result.current.operation).toBe(pending);

  const receiver = renderHook(() => useReceiveOperation(), strictMode);
  const receive = await act(() => receiver.result.current.prepare({ token: original }));
  const peer = renderHook(() => useReceiveOperation(receive), strictMode);
  await act(() => manager.ops.receive.cancel(receive.id, 'Review later'));
  expect(peer.result.current.operation?.state).toBe('rolled_back');
  expect(receiver.result.current.operation).toBe(peer.result.current.operation);

  // The other component still observes the cancellation, but only the caller
  // sees the failure of an attempt to execute that cancelled Receive.
  await act(async () => {
    await expect(receiver.result.current.execute()).rejects.toThrow('rolled_back');
  });
  expect(receiver.result.current.actionError).toBeInstanceOf(Error);
  expect(receiver.result.current.readError).toBeNull();
  expect(peer.result.current.actionError).toBeNull();
  await act(() => receiver.result.current.prepare({ token: original }));
  expect(receiver.result.current.actionError).toBeNull();
  await act(() => receiver.result.current.execute());
  expect(receiver.result.current.operation?.state).toBe('finalized');
  expect(peer.result.current.operation?.state).toBe('rolled_back');

  await act(() => first.result.current.finalize());
  expect(first.result.current.operation?.state).toBe('finalized');
  expect(second.result.current.operation).toBe(first.result.current.operation);
  expect(await manager.ops.send.get(prepared.id)).toMatchObject({
    state: 'finalized',
    revision: first.result.current.operation?.revision,
  });
});

async function meltQuote(amount: number) {
  // The test mint can quote its own invoice. Neither Melt will submit a payment.
  const { request } = await manager.quotes.mint.create({ mintUrl, method: 'bolt11', amount, unit });
  return manager.quotes.melt.create({
    mintUrl,
    method: 'bolt11',
    methodData: { invoice: request },
    unit,
  });
}

it('shares Mint and Melt lifecycle events and keeps a prior Melt selected by its peer', async () => {
  const { mint, pending } = await prepareMint();
  const mintPeer = renderHook(() => useMintOperation(pending), strictMode);
  await act(() => manager.ops.mint.execute(pending.id));
  expect(mint.result.current.operation?.state).toBe('finalized');
  expect(mintPeer.result.current.operation).toBe(mint.result.current.operation);

  const melt = renderHook(() => useMeltOperation(), strictMode);
  const quote = await meltQuote(10);
  const prepared = await act(() => melt.result.current.prepare({ quote }));
  expect(melt.result.current.operation?.state).toBe('prepared');
  const meltPeer = renderHook(() => useMeltOperation(prepared), strictMode);
  await act(() => manager.ops.melt.cancel(prepared.id, 'Change amount'));
  expect(meltPeer.result.current.operation?.state).toBe('rolled_back');
  expect(melt.result.current.operation).toBe(meltPeer.result.current.operation);

  const replacement = await meltQuote(15);
  const retry = await act(() => melt.result.current.prepare({ quote: replacement }));
  await act(() => melt.result.current.cancel('Pay later'));
  expect(melt.result.current.operation).toMatchObject({ state: 'rolled_back', error: 'Pay later' });
  expect(meltPeer.result.current.operation?.error).toBe('Change amount');
  expect(await manager.ops.melt.get(retry.id)).toMatchObject({
    state: 'rolled_back',
    error: 'Pay later',
  });
});
