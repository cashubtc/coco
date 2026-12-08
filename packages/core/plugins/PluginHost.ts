import type { Cleanup, Plugin, PluginContext, PluginHostContext } from './types.ts';
import { DuplicatePluginRegistrationError, ExtensionRegistrationError } from './types.ts';

interface RegisteredPlugin {
  name: string;
  onInit(): Cleanup;
  onReady(): Cleanup;
  onDispose(): void | Promise<void>;
}

export class PluginHost {
  private readonly plugins = new Map<object, RegisteredPlugin>();
  private readonly cleanups: Array<() => void | Promise<void>> = [];
  private readonly extensions: Record<string, unknown> = {};
  private readonly initializedPlugins = new WeakSet<RegisteredPlugin>();
  private readonly readyPlugins = new WeakSet<RegisteredPlugin>();
  private readonly initPromises = new WeakMap<RegisteredPlugin, Promise<void>>();
  private readonly readyPromises = new WeakMap<RegisteredPlugin, Promise<void>>();
  private readonly lifecyclePromises = new Set<Promise<void>>();
  private initialized = false;
  private readyPhase = false;
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(private readonly context: PluginHostContext) {}

  use(plugin: Plugin): void {
    if (this.disposePromise || this.disposed) {
      throw new Error('Cannot register plugin after disposal has started');
    }

    if (this.plugins.has(plugin)) {
      throw new DuplicatePluginRegistrationError(plugin.name);
    }

    if (
      (plugin as { required?: unknown }).required !== undefined ||
      (plugin as { optional?: unknown }).optional !== undefined
    ) {
      throw new Error(
        `Plugin "${plugin.name}" uses removed service declarations (required/optional); migrate to PluginContext`,
      );
    }

    const ctx: PluginContext = {
      ...this.context,
      registerExtension: (key: string, api: unknown) => {
        if (key in this.extensions) throw new ExtensionRegistrationError(plugin.name, key);
        this.extensions[key] = api;
      },
    };
    const registered: RegisteredPlugin = {
      name: plugin.name,
      onInit: () => plugin.onInit?.(ctx),
      onReady: () => plugin.onReady?.(ctx),
      onDispose: () => plugin.onDispose?.(),
    };
    this.plugins.set(plugin, registered);
    if (this.initialized) {
      void this.trackLifecycle(this.initializeRuntimePlugin(registered));
    }
  }

  async init(): Promise<void> {
    if (this.disposePromise || this.disposed) {
      throw new Error('Cannot initialize plugins after disposal has started');
    }

    this.initialized = true;
    for (const p of this.plugins.values()) {
      await this.ensureInitialized(p);
    }
  }

  async ready(): Promise<void> {
    if (this.disposePromise || this.disposed) {
      throw new Error('Cannot mark plugins ready after disposal has started');
    }

    if (!this.initialized) return;
    this.readyPhase = true;
    for (const p of this.plugins.values()) {
      await this.ensureReady(p);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) {
      await this.disposePromise;
      return;
    }
    if (this.disposed) return;

    this.disposePromise = this.runDispose();
    await this.disposePromise;
  }

  private async runDispose(): Promise<void> {
    await this.waitForLifecycle();

    // Do not run onDispose when startup failed before plugin lifecycle admission.
    if (!this.initialized) {
      this.disposed = true;
      return;
    }

    const errors: unknown[] = [];
    for (const p of this.plugins.values()) {
      try {
        await p.onDispose();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('Plugin dispose error', { plugin: p.name, err });
        errors.push(err);
      }
    }
    while (this.cleanups.length) {
      const fn = this.cleanups.pop()!;
      try {
        await fn();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      // eslint-disable-next-line no-console
      console.error('One or more plugin dispose/cleanup handlers failed');
    }
    this.disposed = true;
    if (errors.length > 0) {
      throw new AggregateError(errors, 'One or more plugin dispose/cleanup handlers failed');
    }
  }

  private async initializeRuntimePlugin(plugin: RegisteredPlugin): Promise<void> {
    await this.ensureInitialized(plugin);
    if (this.readyPhase) {
      await this.ensureReady(plugin);
    }
  }

  private trackLifecycle(promise: Promise<void>): Promise<void> {
    this.lifecyclePromises.add(promise);
    void promise.then(
      () => {
        this.lifecyclePromises.delete(promise);
      },
      () => {
        this.lifecyclePromises.delete(promise);
      },
    );
    return promise;
  }

  private async waitForLifecycle(): Promise<void> {
    while (this.lifecyclePromises.size > 0) {
      await Promise.allSettled([...this.lifecyclePromises]);
    }
  }

  /**
   * Get all registered plugin extensions
   */
  getExtensions(): Record<string, unknown> {
    return this.extensions;
  }

  private async ensureInitialized(plugin: RegisteredPlugin): Promise<void> {
    if (this.initializedPlugins.has(plugin)) return;

    const existing = this.initPromises.get(plugin);
    if (existing) {
      await existing;
      return;
    }

    const promise = this.trackLifecycle(
      this.runInit(plugin)
        .then(() => {
          this.initializedPlugins.add(plugin);
        })
        .finally(() => {
          this.initPromises.delete(plugin);
        }),
    );

    this.initPromises.set(plugin, promise);
    await promise;
  }

  private async ensureReady(plugin: RegisteredPlugin): Promise<void> {
    await this.ensureInitialized(plugin);
    if (this.readyPlugins.has(plugin)) return;

    const existing = this.readyPromises.get(plugin);
    if (existing) {
      await existing;
      return;
    }

    const promise = this.trackLifecycle(
      this.runReady(plugin)
        .then(() => {
          this.readyPlugins.add(plugin);
        })
        .finally(() => {
          this.readyPromises.delete(plugin);
        }),
    );

    this.readyPromises.set(plugin, promise);
    await promise;
  }

  private async runInit(plugin: RegisteredPlugin): Promise<void> {
    try {
      const cleanup = await plugin.onInit();
      if (typeof cleanup === 'function') this.cleanups.push(cleanup);
    } catch (err) {
      if (err instanceof ExtensionRegistrationError) {
        throw err;
      }
      // eslint-disable-next-line no-console
      console.error('Plugin init error', { plugin: plugin.name, err });
    }
  }

  private async runReady(plugin: RegisteredPlugin): Promise<void> {
    try {
      const cleanup = await plugin.onReady();
      if (typeof cleanup === 'function') this.cleanups.push(cleanup);
    } catch (err) {
      if (err instanceof ExtensionRegistrationError) {
        throw err;
      }
      // eslint-disable-next-line no-console
      console.error('Plugin ready error', { plugin: plugin.name, err });
    }
  }
}
