import { initializeCoco, MemoryRepositories, type Manager } from '@cashu/coco-core';
import { cleanup, render } from '@testing-library/react';
import { useContext } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { sessionConfig } from '../../test/session';
import { createDeferred } from '../../test/testUtils';
import { ManagerCtx, useManagerContext } from '../contexts/ManagerContext';
import { ManagerProvider } from './Manager';
import { CocoCashuProvider } from './root';

const appManagers: Manager[] = [];

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  for (const manager of appManagers.splice(0)) await manager.dispose();
});

function config() {
  return sessionConfig(new MemoryRepositories(), crypto.getRandomValues(new Uint8Array(64)));
}

async function appManager() {
  const manager = await initializeCoco(config());
  appManagers.push(manager);
  return manager;
}

for (const Provider of [ManagerProvider, CocoCashuProvider]) {
  it(`${Provider.name} accepts a new Manager only on remount and leaves disposal to the app`, async () => {
    const first = await appManager();
    const second = await appManager();
    const dispose = vi.spyOn(first, 'dispose');
    // Read the raw context so a guard in the consumer hooks cannot hide a provider bug.
    function Current() {
      const { manager } = useContext(ManagerCtx);
      return (
        <output>{manager === first ? 'first' : manager === second ? 'second' : 'missing'}</output>
      );
    }
    const page = (manager: Manager, key: number) => (
      <Provider key={key} manager={manager}>
        <Current />
      </Provider>
    );
    const view = render(page(first, 1), { reactStrictMode: true });
    const child = view.getByText('first');
    view.rerender(page(first, 1));
    expect(view.getByText('first')).toBe(child);
    view.rerender(page(second, 2));
    await view.findByText('second');
    expect(dispose).not.toHaveBeenCalled();
    expect(() => view.rerender(page(first, 2))).toThrow(/remount.*key/i);
  });
}

it('allows a custom ManagerCtx to become ready and rejects subsequent Manager replacement', async () => {
  const first = await appManager();
  const second = await appManager();
  function Current() {
    const { manager } = useManagerContext();
    return <output>{manager === null ? 'waiting' : manager === first ? 'first' : 'second'}</output>;
  }
  const page = (manager: Manager | null, key: number) => (
    <ManagerCtx.Provider
      key={key}
      value={{
        manager,
        ready: manager !== null,
        error: null,
        waitUntilReady: async () => manager ?? first,
      }}
    >
      <Current />
    </ManagerCtx.Provider>
  );
  const view = render(page(first, 1), { reactStrictMode: true });
  expect(view.container.textContent).toBe('first');
  view.rerender(page(null, 2));
  expect(view.container.textContent).toBe('waiting');
  view.rerender(page(second, 2));
  expect(view.container.textContent).toBe('second');
  expect(() => view.rerender(page(first, 2))).toThrow(/remount.*key/i);
});

it('uses the initial config through StrictMode replay and disposes its Manager on keyed remount', async () => {
  const init = vi.fn();
  const disposed = createDeferred<void>();
  const dispose = vi.fn(disposed.resolve);
  const supplied = await appManager();
  const initial = config();
  const other = config();
  const otherInit = vi.spyOn(other.repo, 'init');
  const view = render(
    <CocoCashuProvider
      config={{
        ...initial,
        plugins: [{ name: 'lifetime', onInit: init, onDispose: dispose }],
      }}
      fallback={<div>Loading wallet</div>}
    >
      <div>Wallet ready</div>
    </CocoCashuProvider>,
    { reactStrictMode: true },
  );
  expect(view.container.textContent).toBe('Loading wallet');
  await view.findByText('Wallet ready');
  view.rerender(
    <CocoCashuProvider config={{ ...other }}>
      <div>Updated children</div>
    </CocoCashuProvider>,
  );
  expect(view.container.textContent).toBe('Updated children');
  expect(init).toHaveBeenCalledOnce();
  expect(otherInit).not.toHaveBeenCalled();
  expect(dispose).not.toHaveBeenCalled();
  view.rerender(
    <CocoCashuProvider key="next" manager={supplied}>
      <div>App session</div>
    </CocoCashuProvider>,
  );
  await view.findByText('App session');
  await disposed.promise;
  expect(dispose).toHaveBeenCalledOnce();
});

it('renders an initialization error fallback', async () => {
  const initial = config();
  vi.spyOn(initial.repo, 'init').mockRejectedValue('storage unavailable');
  const view = render(
    <CocoCashuProvider
      config={initial}
      errorFallback={(error) => <div>Failed: {error.message}</div>}
    >
      <div>Wallet ready</div>
    </CocoCashuProvider>,
  );
  await view.findByText('Failed: storage unavailable');
  expect(view.queryByText('Wallet ready')).toBeNull();
});

it('disposes a Manager that finishes initialization after unmount', async () => {
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  const disposed = createDeferred<void>();
  const plugin = {
    name: 'slow initialization',
    async onInit() {
      started.resolve();
      await release.promise;
    },
    onDispose: disposed.resolve,
  };
  const view = render(
    <CocoCashuProvider config={{ ...config(), plugins: [plugin] }}>
      <div>Wallet ready</div>
    </CocoCashuProvider>,
    { reactStrictMode: true },
  );
  await started.promise;
  view.unmount();
  release.resolve();
  await disposed.promise;
});

it('requires a remount to switch between app and provider ownership in either direction', async () => {
  const supplied = await appManager();
  const owned = config();
  const fromApp = (
    <CocoCashuProvider manager={supplied}>
      <div>App</div>
    </CocoCashuProvider>
  );
  const fromConfig = (
    <CocoCashuProvider config={owned}>
      <div>Provider</div>
    </CocoCashuProvider>
  );
  const app = render(fromApp);
  expect(() => app.rerender(fromConfig)).toThrow(/remount.*key/i);
  const provider = render(fromConfig);
  await provider.findByText('Provider');
  expect(() => provider.rerender(fromApp)).toThrow(/remount.*key/i);
});
