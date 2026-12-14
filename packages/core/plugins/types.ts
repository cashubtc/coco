import type {
  HistoryApi,
  MintApi,
  OpsApi,
  PaymentRequestsApi,
  QuoteApi,
  WalletApi,
} from '../api/index.ts';
import type { CoreEvents } from '../events/types.ts';
import type { PaymentRequestReceiveTransportHandler } from '../infra/handlers/paymentRequestReceive/PaymentRequestReceiveTransportHandlerProvider.ts';

export type CleanupFn = () => void | Promise<void>;
export type Cleanup = void | CleanupFn | Promise<void | CleanupFn>;

/**
 * Consumer APIs and registration hooks provided to trusted plugins.
 *
 * Excludes session ownership (`dispose`, `use`, `ext`, `subscriptions`, `ensureSubscriptions`),
 * secret-key export (`keyring`), mint auth sessions (`auth`), Wallet Seed access, and internal
 * services.
 */
export interface PluginContext {
  readonly mint: MintApi;
  readonly wallet: WalletApi;
  readonly history: HistoryApi;
  readonly ops: OpsApi;
  readonly quotes: QuoteApi;
  readonly paymentRequests: PaymentRequestsApi;
  /** Coco invokes listeners in order without waiting for promises. Return the unsubscribe function for cleanup. */
  on<E extends keyof CoreEvents>(
    event: E,
    handler: (payload: CoreEvents[E]) => void | Promise<void>,
  ): () => void;
  /** Like `on`, but delivers at most once, even across overlapping emissions. */
  once<E extends keyof CoreEvents>(
    event: E,
    handler: (payload: CoreEvents[E]) => void | Promise<void>,
  ): () => void;
  /** Remove an `on` listener from future emissions using its original function. */
  off<E extends keyof CoreEvents>(
    event: E,
    handler: (payload: CoreEvents[E]) => void | Promise<void>,
  ): void;
  /**
   * Register an API extension accessible via manager.ext.<key>
   * @param key - Unique identifier for this extension
   * @param api - The API object to expose
   * @throws ExtensionRegistrationError if key is already registered
   */
  registerExtension<K extends string>(key: K, api: unknown): void;
  /**
   * Register a transport handler that Coco activates and deactivates for incoming payment requests.
   * @returns An unregister function that can be returned directly from a lifecycle hook for cleanup.
   */
  registerIncomingPaymentTransport(handler: PaymentRequestReceiveTransportHandler): () => void;
}

/** Host-provided consumer APIs and registration hooks shared across plugins. */
export type PluginHostContext = Omit<PluginContext, 'registerExtension'>;

/** A trusted extension participating in a Coco Session lifecycle. */
export interface Plugin {
  name: string;
  /** @deprecated Removed with ServiceMap; migrate to PluginContext consumer APIs. */
  required?: never;
  /** @deprecated Removed with ServiceMap; migrate to PluginContext consumer APIs. */
  optional?: never;
  onInit?: (ctx: PluginContext) => Cleanup;
  onReady?: (ctx: PluginContext) => Cleanup;
  onDispose?: () => void | Promise<void>;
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
