import { initializeCoco, Manager, MemoryRepositories } from '@cashu/coco-core';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { sessionConfig } from '../../test/session';
import { createDeferred } from '../../test/testUtils';
import { useManager } from '../contexts/ManagerContext';
import { ManagerProvider } from './Manager';
import { CocoCashuProvider } from './root';

const appManagers: Manager[] = [];

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  for (const manager of appManagers.splice(0)) await manager.dispose();
});

function createConfig() {
  return sessionConfig(new MemoryRepositories(), crypto.getRandomValues(new Uint8Array(64)));
}

async function appManager() {
  const manager = await initializeCoco(createConfig());
  appManagers.push(manager);
  return manager;
}

for (const Provider of [ManagerProvider, CocoCashuProvider]) {
  it(`${Provider.name} preserves child state only for the same app-owned Manager`, async () => {
    const first = await appManager();
    const second = await appManager();
    const dispose = vi.spyOn(Manager.prototype, 'dispose');
    const ensureSubscriptions = vi.spyOn(Manager.prototype, 'ensureSubscriptions');

    let manager = first;
    const { result, rerender, unmount } = renderHook(
      () => {
        const [draft, setDraft] = useState('');
        return { manager: useManager(), draft, setDraft };
      },
      {
        reactStrictMode: true,
        wrapper: ({ children }) => <Provider manager={manager}>{children}</Provider>,
      },
    );

    act(() => result.current.setDraft('first wallet'));
    rerender();
    expect(result.current.manager).toBe(first);
    expect(result.current.draft).toBe('first wallet');

    manager = second;
    rerender();
    expect(result.current.manager).toBe(second);
    expect(result.current.draft).toBe('');
    await act(async () => unmount());
    expect(dispose).not.toHaveBeenCalled();
    expect(ensureSubscriptions).not.toHaveBeenCalled();
  });
}

it('keeps inline config initial-only in StrictMode and disposes each owned Manager', async () => {
  const ensureSubscriptions = vi.spyOn(Manager.prototype, 'ensureSubscriptions');
  const plugin = { name: 'lifecycle', onInit: vi.fn(), onDispose: vi.fn() };
  let config = createConfig();
  let key = 1;
  const { result, rerender, unmount } = renderHook(useManager, {
    reactStrictMode: true,
    wrapper: ({ children }) => (
      <CocoCashuProvider
        key={key}
        config={{ ...config, plugins: [plugin] }}
        fallback="Loading wallet"
      >
        {children}
      </CocoCashuProvider>
    ),
  });

  expect(screen.queryByText('Loading wallet')).not.toBeNull();
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toBeInstanceOf(Manager));
  const manager = result.current;
  config = createConfig();
  await act(async () => rerender());
  expect(result.current).toBe(manager);
  expect(plugin.onInit).toHaveBeenCalledOnce();
  expect(plugin.onDispose).not.toHaveBeenCalled();

  key = 2;
  rerender();
  await waitFor(() => {
    expect(result.current).toBeInstanceOf(Manager);
    expect(result.current).not.toBe(manager);
  });
  expect(plugin.onInit).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(plugin.onDispose).toHaveBeenCalledOnce());
  unmount();
  await waitFor(() => expect(plugin.onDispose).toHaveBeenCalledTimes(2));
  expect(ensureSubscriptions).not.toHaveBeenCalled();
});

it('disposes the owned Manager when initialization finishes after StrictMode unmount', async () => {
  const ensureSubscriptions = vi.spyOn(Manager.prototype, 'ensureSubscriptions');
  const ready = createDeferred<void>();
  const plugin = { name: 'delayed', onInit: vi.fn(() => ready.promise), onDispose: vi.fn() };
  const { unmount } = render(
    <CocoCashuProvider config={{ ...createConfig(), plugins: [plugin] }}>
      Wallet ready
    </CocoCashuProvider>,
    { reactStrictMode: true },
  );
  await waitFor(() => expect(plugin.onInit).toHaveBeenCalledOnce());
  unmount();
  ready.resolve();
  await waitFor(() => expect(plugin.onDispose).toHaveBeenCalledOnce());
  expect(ensureSubscriptions).not.toHaveBeenCalled();
});

it('renders an initialization error fallback', async () => {
  const config = createConfig();
  vi.spyOn(config.repo, 'init').mockRejectedValue(new Error('storage unavailable'));
  const { findByText, queryByText } = render(
    <CocoCashuProvider
      config={config}
      errorFallback={(error) => <div>Failed: {error.message}</div>}
    >
      <div>Wallet ready</div>
    </CocoCashuProvider>,
  );

  expect(await findByText('Failed: storage unavailable')).toBeDefined();
  expect(queryByText('Wallet ready')).toBeNull();
});
