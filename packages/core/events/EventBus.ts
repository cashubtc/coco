export type EventHandler<Payload> = (payload: Payload) => void | Promise<void>;

export type EventBusOptions<Events extends { [K in keyof Events]: unknown }> = {
  onError?: (args: { event: keyof Events }) => void | Promise<void>;
};

export class EventBus<Events extends { [K in keyof Events]: unknown }> {
  private readonly listeners = new Map<keyof Events, Set<EventHandler<unknown>>>();
  constructor(private readonly options: EventBusOptions<Events> = {}) {}

  on<E extends keyof Events>(event: E, handler: EventHandler<Events[E]>): () => void {
    let listeners = this.listeners.get(event);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(event, listeners);
    }
    listeners.add(handler as EventHandler<unknown>);
    return () => this.off(event, handler);
  }

  once<E extends keyof Events>(event: E, handler: EventHandler<Events[E]>): () => void {
    let delivered = false;
    const wrapped: EventHandler<Events[E]> = (payload) => {
      // Overlapping emissions can both have snapshotted this wrapper.
      if (delivered) return;
      delivered = true;
      this.off(event, wrapped);
      return handler(payload);
    };
    return this.on(event, wrapped);
  }

  off<E extends keyof Events>(event: E, handler: EventHandler<Events[E]>): void {
    const listeners = this.listeners.get(event);
    if (!listeners) return;
    listeners.delete(handler as EventHandler<unknown>);
    if (listeners.size === 0) this.listeners.delete(event);
  }

  /** Start the snapshot inline in registration order. Each listener owns its work. */
  emit<E extends keyof Events>(event: E, payload: Events[E]): void {
    const listeners = this.listeners.get(event);
    if (!listeners) return;
    for (const handler of Array.from(listeners)) {
      try {
        const work = handler(payload);
        if (work) void Promise.resolve(work).catch(() => this.reportFailure(event));
      } catch {
        void this.reportFailure(event);
      }
    }
  }

  private async reportFailure(event: keyof Events): Promise<void> {
    try {
      // Neither the payload nor an arbitrary listener error is safe to log.
      await this.options.onError?.({ event });
    } catch {
      // A failing reporter must not interrupt delivery or cause an unhandled rejection.
    }
  }
}
