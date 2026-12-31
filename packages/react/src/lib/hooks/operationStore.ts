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
  read?: ReturnType<typeof shareRead>;
}

// If a Manager switch replaces this request, existing observers should settle with
// the replacement too, even if the original request is still blocked or later fails.
function shareRead(request: Promise<void>) {
  let follow!: (replacement: Promise<void>) => void;
  const promise = new Promise<void>((resolve, reject) => {
    follow = resolve;
    request.then(resolve, reject);
  });
  return { promise, follow, stale: false };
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
      // React can disconnect and reconnect the same observer (Activity or StrictMode).
      // Keep its last snapshot local while detached. A new mount can't see it.
      let previous: Entry<T> | undefined;
      const snapshot = () => (id === null ? null : getSnapshot(id, previous?.record ?? initial));

      function subscribe(notify: Listener) {
        if (id === null) return () => {};
        const latest = snapshot();
        const entry = entries.get(id) ??
          previous ?? { record: null, listeners: new Set<Listener>() };
        previous = entry;
        entries.set(id, entry);
        unsubscribe ??= kind.listen(manager, observe);
        entry.listeners.add(notify);
        if (latest) observe(latest);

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

      return { subscribe, getSnapshot: snapshot };
    }

    function invalidateRead(id: string) {
      const read = entries.get(id)?.read;
      if (read) read.stale = true;
    }

    function hydrate(id: string) {
      const entry = entries.get(id);
      if (!entry) return Promise.resolve();
      const previous = entry.read;
      if (previous && !previous.stale) return previous.promise;

      const before = entry.record;
      const request = requireOperation((key) => kind.read(manager, key), id)
        .then((record) => {
          if (entries.get(id) !== entry || entry.read !== read) return;
          // An event received during the read wins a tie with a legacy snapshot.
          if (entry.record && entry.record !== before && kind.compare(record, entry.record) === 0)
            return;
          observe(record);
        })
        .finally(() => {
          if (entry.read === read) entry.read = undefined;
        });
      const read = shareRead(request);
      entry.read = read;
      previous?.follow(read.promise);
      return read.promise;
    }

    return { observer, getSnapshot, observe, invalidateRead, hydrate };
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
