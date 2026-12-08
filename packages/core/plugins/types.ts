import type { PluginGroups } from './capabilities.ts';

/** Consumer API groups and registration hooks supported in Plugin.required. */
export type PluginCapability = keyof PluginGroups;

type GroupAtPath<P extends PluginCapability> = P extends `${infer Parent}.${infer Child}`
  ? { [K in Parent]: { [C in Child]: PluginGroups[P] } }
  : { [K in P]: PluginGroups[P] };

type PluginApi<Req extends readonly PluginCapability[]> = Req extends readonly [
  infer First extends PluginCapability,
  ...infer Rest extends readonly PluginCapability[],
]
  ? GroupAtPath<First> & PluginApi<Rest>
  : {};

/** The API contains only the paths declared by this plugin. */
export interface PluginContext<
  Req extends readonly PluginCapability[] = readonly PluginCapability[],
> {
  api: PluginApi<Req>;
  /**
   * Register an API extension accessible via manager.ext.<key>
   * @param key - Unique identifier for this extension
   * @param api - The API object to expose
   * @throws ExtensionRegistrationError if key is already registered
   */
  registerExtension<K extends string>(key: K, api: unknown): void;
}

export type CleanupFn = () => void | Promise<void>;
export type Cleanup = void | CleanupFn | Promise<void | CleanupFn>;

/** A trusted extension. Each path in required grants the corresponding group on ctx.api. */
export interface Plugin<Req extends readonly PluginCapability[] = readonly PluginCapability[]> {
  name: string;
  required: Req;
  onInit?(ctx: PluginContext<Req>): Cleanup;
  onReady?(ctx: PluginContext<Req>): Cleanup;
  onDispose?(): void | Promise<void>;
}

/**
 * Base interface for plugin extensions.
 * Plugin authors should augment this interface via module augmentation:
 *
 * @example
 * declare module '@cashu/coco-core/plugin' {
 *   interface PluginExtensions {
 *     myPlugin: MyPluginApi;
 *   }
 * }
 */
export interface PluginExtensions {}

/**
 * Error thrown when a plugin attempts to register an extension key that is already registered.
 */
export class ExtensionRegistrationError extends Error {
  constructor(pluginName: string, key: string) {
    super(
      `Plugin "${pluginName}" attempted to register extension "${key}", but it is already registered`,
    );
    this.name = 'ExtensionRegistrationError';
  }
}

/**
 * Error thrown when the same plugin instance is registered more than once.
 */
export class DuplicatePluginRegistrationError extends Error {
  constructor(pluginName: string) {
    super(`Plugin "${pluginName}" is already registered`);
    this.name = 'DuplicatePluginRegistrationError';
  }
}
