export type EventHandler<Payload> = (payload: Payload) => void | Promise<void>;

export type EventBusOptions<Events extends { [K in keyof Events]: unknown }> = {
  onError?: (args: {
    event: keyof Events;
    payload: Events[keyof Events];
    error: unknown;
  }) => void | Promise<void>;
  throwOnError?: boolean;
};

export type EmitOptions = {
  throwOnError?: boolean;
  failFast?: boolean; // stops on the first listener error when throwOnError is enabled
};

type Delivery = 'await' | 'notify';

export class EventBus<Events extends { [K in keyof Events]: unknown }> {
  private readonly listeners = new Map<keyof Events, Map<EventHandler<unknown>, Delivery>>();
  constructor(private readonly options: EventBusOptions<Events> = {}) {}

  on<E extends keyof Events>(
    event: E,
    handler: EventHandler<Events[E]>,
    delivery: Delivery = 'await',
  ): () => void {
    let listeners = this.listeners.get(event);
    if (!listeners) {
      listeners = new Map();
      this.listeners.set(event, listeners);
    }
    listeners.set(handler as EventHandler<unknown>, delivery);
    return () => this.off(event, handler);
  }

  once<E extends keyof Events>(
    event: E,
    handler: EventHandler<Events[E]>,
    delivery: Delivery = 'await',
  ): () => void {
    let delivered = false;
    const wrapped: EventHandler<Events[E]> = async (payload) => {
      // Overlapping emissions can both have snapshotted this wrapper.
      if (delivered) return;
      delivered = true;
      this.off(event, wrapped);
      await handler(payload);
    };
    return this.on(event, wrapped, delivery);
  }

  off<E extends keyof Events>(event: E, handler: EventHandler<Events[E]>): void {
    const listeners = this.listeners.get(event);
    if (!listeners) return;
    listeners.delete(handler as EventHandler<unknown>);
    if (listeners.size === 0) this.listeners.delete(event);
  }

  // Start public listeners inline so later subscribers can schedule work in this dispatch.
  private async notify<E extends keyof Events>(
    event: E,
    payload: Events[E],
    handler: EventHandler<unknown>,
  ): Promise<void> {
    try {
      await handler(payload);
    } catch (error) {
      try {
        await this.options.onError?.({ event, payload, error });
      } catch {
        // A failing reporter must not cause an unhandled rejection.
      }
    }
  }

  /** Invoke the snapshot in registration order, awaiting only internal listeners. */
  async emit<E extends keyof Events>(
    event: E,
    payload: Events[E],
    options?: EmitOptions,
  ): Promise<void> {
    const listeners = this.listeners.get(event);
    if (!listeners) return;

    const handlers = Array.from(listeners);
    const effectiveThrow = options?.throwOnError ?? this.options.throwOnError ?? false;

    const collectedErrors: unknown[] = [];
    for (const [handler, delivery] of handlers) {
      if (delivery === 'notify') {
        void this.notify(event, payload, handler);
        continue;
      }
      try {
        await handler(payload);
      } catch (error) {
        if (this.options.onError) await this.options.onError({ event, payload, error });
        if (effectiveThrow && options?.failFast) {
          throw error;
        }
        if (effectiveThrow) {
          collectedErrors.push(error);
        }
      }
    }
    if (collectedErrors.length && effectiveThrow) {
      throw new AggregateError(
        collectedErrors,
        `Event "${String(event)}" had ${collectedErrors.length} handler error(s)`,
      );
    }
  }
}
