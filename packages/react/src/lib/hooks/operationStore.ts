import type { Manager } from '@cashu/coco-core';

type Listener = () => void;

interface OperationKind<T> {
  read(manager: Manager, id: string): Promise<T | null>;
  listen(manager: Manager, observe: (record: T) => void): () => void;
  compare(next: T, previous: T): number;
}

interface Snapshot<T> {
  operation: T | null;
  isLoading: boolean;
  readError: Error | null;
}

interface Entry<T> {
  snapshot: Snapshot<T>;
  listeners: Set<Listener>;
  reading?: boolean;
}

const empty = { operation: null, isLoading: false, readError: null };

function publish<T>(entry: Entry<T>, snapshot: Snapshot<T>) {
  entry.snapshot = snapshot;
  for (const notify of entry.listeners) notify();
}

/** Each operation kind owns a separate, typed set of Manager stores. */
export function createOperationStore<T extends { id: string }>(kind: OperationKind<T>) {
  const stores = new WeakMap<Manager, ReturnType<typeof createStore>>();

  function createStore(manager: Manager) {
    const entries = new Map<string, Entry<T>>();
    let unsubscribe: (() => void) | undefined;

    function apply(entry: Entry<T>, operation: T, fromRead = false) {
      const current = entry.snapshot.operation;
      const latest = current && kind.compare(operation, current) < 0 ? current : operation;
      if (current === latest && !(fromRead && entry.snapshot.readError)) return;
      publish(entry, { ...empty, operation: latest });
    }

    function observe(operation: T) {
      const entry = entries.get(operation.id);
      if (entry) apply(entry, operation);
    }

    // A concurrent event or action can supply a record while storage is
    // pending. A failed or equally old initial read must not undo that update.
    async function read(entry: Entry<T>, id: string) {
      entry.reading = true;
      const before = entry.snapshot;
      try {
        const operation = await kind.read(manager, id);
        if (!operation) throw new Error(`Operation ${id} not found`);
        const current = entry.snapshot.operation;
        if (before !== entry.snapshot && current && kind.compare(operation, current) === 0) return;
        apply(entry, operation, true);
      } catch (error) {
        if (before !== entry.snapshot) return;
        const readError = error instanceof Error ? error : new Error(String(error));
        publish(entry, { ...empty, operation: before.operation, readError });
      } finally {
        entry.reading = false;
      }
    }

    function observer(id: string | null, initial: T | null) {
      // A detached observer retains its snapshot across StrictMode or Activity
      // reconnection. Only subscribers put entries into the shared map.
      let local: Entry<T> = {
        snapshot: { ...empty, operation: initial, isLoading: id !== null && !initial },
        listeners: new Set(),
      };

      function getSnapshot() {
        const shared = id === null ? undefined : entries.get(id);
        if (!shared || shared === local) return local.snapshot;
        const current = shared.snapshot.operation;
        const previous = local.snapshot.operation;
        if (previous && (!current || kind.compare(previous, current) > 0)) return local.snapshot;
        return shared.snapshot;
      }

      function subscribe(notify: Listener) {
        if (id === null) return () => {};
        const latest = getSnapshot();
        const entry = entries.get(id) ?? local;
        local = entry;
        entries.set(id, entry);
        unsubscribe ??= kind.listen(manager, observe);
        entry.listeners.add(notify);
        if (latest !== entry.snapshot) publish(entry, latest);
        if (!initial && !entry.reading) void read(entry, id);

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

      // Commands may finish before React subscribes (await prepare(); execute())
      // or after this observer leaves while another one still follows the ID.
      function update(operation: T) {
        apply(entries.get(operation.id) ?? local, operation);
      }

      return { getSnapshot, subscribe, update };
    }

    return { observer, observe };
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
