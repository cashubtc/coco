import type { Manager } from '@cashu/coco-core';
import { normalizeHookError, requireOperation } from './operationHookUtils';

type Listener = () => void;

interface OperationKind<T> {
  read(manager: Manager, id: string): Promise<T | null>;
  listen(manager: Manager, observe: (record: T) => void): () => void;
  compare(next: T, previous: T): number;
}

interface Snapshot<T> {
  operation: T | null;
  readError: Error | null;
}

interface Entry<T> {
  snapshot: Snapshot<T>;
  listeners: Set<Listener>;
  read?: symbol;
}

function publish<T>(entry: Entry<T>, snapshot: Snapshot<T>) {
  entry.snapshot = snapshot;
  for (const notify of entry.listeners) notify();
}

export type OperationStore<T extends { id: string }> = ReturnType<
  ReturnType<typeof createOperationStore<T>>
>;

/** Each operation kind owns a separate, typed set of Manager stores. */
export function createOperationStore<T extends { id: string }>(kind: OperationKind<T>) {
  const stores = new WeakMap<Manager, ReturnType<typeof createStore>>();

  function createStore(manager: Manager) {
    const entries = new Map<string, Entry<T>>();
    let unsubscribe: (() => void) | undefined;

    function observe(record: T, entry = entries.get(record.id)) {
      if (!entry) return;
      const { operation, readError } = entry.snapshot;
      if (operation === record || (operation && kind.compare(record, operation) < 0)) return;
      publish(entry, { operation: record, readError });
    }

    // Only the latest request can publish, including missing rows and failures.
    // A lifecycle event during the read also wins ties with legacy snapshots.
    async function read(id: string, entry: Entry<T>) {
      const request = Symbol();
      entry.read = request;
      const before = entry.snapshot.operation;
      try {
        const record = await requireOperation((key) => kind.read(manager, key), id);
        if (entry.read !== request) return;
        const { operation } = entry.snapshot;
        const order = operation ? kind.compare(record, operation) : 1;
        const accept = order > 0 || (order === 0 && operation === before);
        publish(entry, { operation: accept ? record : operation, readError: null });
      } catch (error) {
        if (entry.read !== request || entry.snapshot.operation !== before) return;
        publish(entry, { operation: before, readError: normalizeHookError(error) });
      } finally {
        if (entry.read === request) entry.read = undefined;
      }
    }

    function observer(id: string | null, initial: T | null = null) {
      // Keep the last snapshot local across StrictMode and Activity reconnects.
      // A prepared record is also usable here before React commits the subscription.
      let local: Entry<T> = {
        snapshot: { operation: initial, readError: null },
        listeners: new Set(),
      };

      function getSnapshot() {
        const shared = id === null ? undefined : entries.get(id);
        if (!shared || shared === local) return local.snapshot;
        const current = shared.snapshot.operation;
        const previous = local.snapshot.operation;
        return previous && (!current || kind.compare(previous, current) > 0)
          ? local.snapshot
          : shared.snapshot;
      }

      function subscribe(notify: Listener) {
        if (id === null) return () => {};
        const latest = getSnapshot().operation;
        const entry = entries.get(id) ?? local;
        local = entry;
        entries.set(id, entry);
        unsubscribe ??= kind.listen(manager, observe);
        entry.listeners.add(notify);
        if (latest) observe(latest);
        if (!initial && !entry.read) void read(id, entry);

        return () => {
          entry.listeners.delete(notify);
          if (entry.listeners.size) return;
          entries.delete(id);
          if (!entries.size) {
            unsubscribe?.();
            unsubscribe = undefined;
          }
        };
      }

      function afterCommand(record?: T) {
        if (id === null) return;
        const entry = entries.get(id) ?? local;
        if (record) observe(record, entry);
        // Never join hydration or make the command's promise wait for observation.
        void read(id, entry);
      }

      return { id, subscribe, getSnapshot, afterCommand };
    }

    function invalidateRead(id: string) {
      const entry = entries.get(id);
      if (entry) entry.read = undefined;
    }

    return { observer, invalidateRead };
  }

  return (manager: Manager) => {
    let store = stores.get(manager);
    if (!store) {
      store = createStore(manager);
      stores.set(manager, store);
    }
    return store;
  };
}
