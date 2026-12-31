import type { Manager } from '@cashu/coco-core';
import { requireOperation } from './operationHookUtils';

type Listener = () => void;

interface OperationKind<T> {
  read(manager: Manager, id: string): Promise<T | null>;
  listen(manager: Manager, observe: (record: T) => void): () => void;
  compare(next: T, previous: T): number;
}

interface Entry<T> {
  record: T | null;
  listeners: Set<Listener>;
  read?: Promise<void>;
}

/** Each operation kind owns a separate, typed set of Manager stores. */
export function createOperationStore<T extends { id: string }>(kind: OperationKind<T>) {
  const stores = new WeakMap<Manager, ReturnType<typeof createStore>>();

  function createStore(manager: Manager) {
    const entries = new Map<string, Entry<T>>();
    let unsubscribe: (() => void) | undefined;

    function observe(record: T) {
      const entry = entries.get(record.id);
      if (!entry || entry.record === record) return;
      if (entry.record && kind.compare(record, entry.record) < 0) return;

      entry.record = record;
      for (const notify of entry.listeners) notify();
    }

    function getSnapshot(id: string, initial: T | null = null) {
      const current = entries.get(id)?.record;
      if (!current) return initial;
      return initial && kind.compare(initial, current) > 0 ? initial : current;
    }

    function observer(id: string | null, initial: T | null) {
      // Only a replay of this subscription can reuse its detached entry and pending
      // read. A new mount or Manager change starts fresh even in the same turn.
      let previous: Entry<T> | undefined;
      const snapshot = () => (id === null ? null : getSnapshot(id, initial));

      function subscribe(notify: Listener) {
        if (id === null) return () => {};
        const entry = entries.get(id) ??
          previous ?? { record: null, listeners: new Set<Listener>() };
        previous = entry;
        entries.set(id, entry);
        unsubscribe ??= kind.listen(manager, observe);
        entry.listeners.add(notify);
        if (initial && snapshot() === initial) observe(initial);

        return () => {
          entry.listeners.delete(notify);
          if (entry.listeners.size) return;
          entries.delete(id);
          entry.record = null;
          if (!entries.size) {
            unsubscribe?.();
            unsubscribe = undefined;
          }
        };
      }

      return { subscribe, getSnapshot: snapshot };
    }

    function hydrate(id: string) {
      const entry = entries.get(id);
      if (!entry) return Promise.resolve();
      if (!entry.read) {
        const before = entry.record;
        entry.read = requireOperation((key) => kind.read(manager, key), id)
          .then((record) => {
            if (entries.get(id) !== entry) return;
            // An event received during the read wins a tie with a legacy snapshot.
            if (entry.record && entry.record !== before && kind.compare(record, entry.record) === 0)
              return;
            observe(record);
          })
          .finally(() => {
            entry.read = undefined;
          });
      }
      return entry.read;
    }

    return { observer, getSnapshot, observe, hydrate };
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
