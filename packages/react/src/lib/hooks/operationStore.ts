import type { Manager } from '@cashu/coco-core';

type Listener = () => void;

export interface OperationRecord {
  id: string;
  updatedAt: number;
  revision?: number;
}

interface OperationKind<T> {
  order: 'revision' | 'updatedAt';
  read(manager: Manager, id: string): Promise<T | null>;
  listen(manager: Manager, observe: (record: T) => void): () => void;
}

interface Snapshot<T> {
  operation: T | null;
  isLoading: boolean;
  readError: Error | null;
}

interface Entry<T> {
  snapshot: Snapshot<T>;
  listeners: Set<Listener>;
  read?: { confirmDeletion: boolean };
}

const empty = { operation: null, isLoading: false, readError: null };

function publish<T>(entry: Entry<T>, snapshot: Snapshot<T>) {
  entry.snapshot = snapshot;
  for (const notify of entry.listeners) notify();
}

/** Each operation kind owns a separate, typed set of Manager stores. */
export function createOperationStore<T extends OperationRecord>(kind: OperationKind<T>) {
  const stores = new WeakMap<Manager, ReturnType<typeof createStore>>();

  function compare(next: T, previous: T) {
    const revision =
      kind.order === 'revision' ? (next.revision ?? 0) - (previous.revision ?? 0) : 0;
    return revision || next.updatedAt - previous.updatedAt;
  }

  function createStore(manager: Manager) {
    const entries = new Map<string, Entry<T>>();
    let unsubscribe: (() => void) | undefined;

    function release(id: string, entry: Entry<T>) {
      if (entries.get(id) !== entry) return;
      entries.delete(id);
      if (!entries.size) {
        unsubscribe?.();
        unsubscribe = undefined;
      }
    }

    function apply(entry: Entry<T>, operation: T, fromRead = false) {
      const current = entry.snapshot.operation;
      const latest = current && compare(operation, current) < 0 ? current : operation;
      if (current === latest && !(fromRead && entry.snapshot.readError)) return;
      publish(entry, { ...empty, operation: latest });
    }

    function observe(operation: T) {
      const entry = entries.get(operation.id);
      if (entry) apply(entry, operation);
    }

    // A newer command can supersede an in-flight read. If a cancellation
    // deleted the record, its replacement read can still confirm the deletion.
    async function read(entry: Entry<T>, id: string, confirmDeletion = false) {
      const request = { confirmDeletion: confirmDeletion || !!entry.read?.confirmDeletion };
      entry.read = request;
      const before = entry.snapshot;
      try {
        const operation = await kind.read(manager, id);
        if (entry.read !== request) return;
        if (!operation) {
          if (before !== entry.snapshot) return;
          if (!request.confirmDeletion) throw new Error(`Operation ${id} not found`);
          // A cancelled init Receive is gone. A new observer of the same ID
          // should start its own read without changing this successful deletion.
          release(id, entry);
          publish(entry, empty);
          return;
        }
        const current = entry.snapshot.operation;
        // Preserve an event over an equal legacy Send or Receive read. Mint
        // and Melt accept timestamp ties in delivery order.
        if (
          kind.order === 'revision' &&
          before !== entry.snapshot &&
          current &&
          compare(operation, current) === 0
        )
          return;
        apply(entry, operation, true);
      } catch (error) {
        if (entry.read !== request || before !== entry.snapshot) return;
        const readError = error instanceof Error ? error : new Error(String(error));
        publish(entry, { ...empty, operation: before.operation, readError });
      } finally {
        if (entry.read === request) entry.read = undefined;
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
        if (id === null || local.snapshot === empty) return empty;
        const shared = entries.get(id);
        if (!shared || shared === local) return local.snapshot;
        const current = shared.snapshot.operation;
        const previous = local.snapshot.operation;
        if (previous && (!current || compare(previous, current) > 0)) return local.snapshot;
        return shared.snapshot;
      }

      function subscribe(notify: Listener) {
        if (id === null || local.snapshot === empty) return () => {};
        const latest = getSnapshot();
        const entry = entries.get(id) ?? local;
        local = entry;
        entries.set(id, entry);
        unsubscribe ??= kind.listen(manager, observe);
        entry.listeners.add(notify);
        if (latest !== entry.snapshot) publish(entry, latest);
        if (!initial && !entry.read) void read(entry, id);

        return () => {
          entry.listeners.delete(notify);
          if (!entry.listeners.size) release(id, entry);
        };
      }

      // Commands may finish before React subscribes (await prepare(); execute())
      // or after this observer leaves while another one still follows the ID.
      function update(operation: T) {
        if (local.snapshot !== empty) apply(entries.get(operation.id) ?? local, operation, true);
      }

      function reread(confirmDeletion = false) {
        if (id !== null && local.snapshot !== empty)
          void read(entries.get(id) ?? local, id, confirmDeletion);
      }

      return { getSnapshot, subscribe, update, reread };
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

export type OperationStore<T extends OperationRecord> = ReturnType<
  ReturnType<typeof createOperationStore<T>>
>;
