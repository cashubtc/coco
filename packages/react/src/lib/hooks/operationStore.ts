import type { Manager } from '@cashu/coco-core';

type Listener = () => void;

export interface OperationRecord {
  id: string;
  updatedAt: number;
  revision?: number;
}

interface OperationKind<T> {
  order: 'revision' | 'updatedAt';
  canBeDeleted?(record: T): boolean;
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
  read?: { subscribed: boolean };
}

class MissingOperationError extends Error {}

export function normalizeOperationError(reason: unknown): Error {
  try {
    return reason instanceof Error ? reason : new Error(String(reason));
  } catch {
    // A rejection can lack a usable toString(). Formatting it must never throw.
    return new Error('Operation failed', { cause: reason });
  }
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
      // StrictMode reconnects immediately and can reuse the same read. Across
      // a real gap it may predate a missed event, so reconnect with a new read.
      const request = entry.read;
      if (request) {
        queueMicrotask(() => {
          if (!entry.listeners.size) request.subscribed = false;
        });
      }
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

    async function read(entry: Entry<T>, id: string) {
      const request = { subscribed: entry.listeners.size > 0 };
      entry.read = request;
      const before = entry.snapshot;
      try {
        const operation = await kind.read(manager, id);
        // A missing legacy Receive draft confirms deletion, even if another
        // read started or failed in the meantime. A new ID has no such record.
        const current = entry.snapshot.operation;
        if (!operation && current && kind.canBeDeleted?.(current)) {
          entry.read = undefined;
          release(id, entry);
          publish(entry, empty);
          return;
        }
        if (entry.read !== request) return;
        if (!operation) throw new MissingOperationError(`Operation ${id} not found`);
        // Keep the current object when Send/Receive ties on revision and timestamp,
        // or when a concurrent update changed the snapshot during this read.
        const keepCurrent =
          current &&
          compare(operation, current) === 0 &&
          (kind.order === 'revision' || before !== entry.snapshot);
        apply(entry, keepCurrent ? current : operation, true);
      } catch (error) {
        if (entry.read !== request || before !== entry.snapshot) return;
        const readError = normalizeOperationError(error);
        publish(entry, { ...empty, operation: before.operation, readError });
      } finally {
        if (entry.read === request) entry.read = undefined;
      }
    }

    function observer(id: string | null, initial: T | null) {
      // A detached observer retains its snapshot across StrictMode or Activity
      // reconnection. Only subscribers put entries into the shared map.
      const initialSnapshot: Snapshot<T> =
        id === null ? empty : { ...empty, operation: initial, isLoading: !initial };
      let local: Entry<T> = {
        snapshot: initialSnapshot,
        listeners: new Set(),
      };

      function getSnapshot() {
        if (id === null || local.snapshot === empty) return empty;
        const shared = entries.get(id);
        if (!shared || shared === local) return local.snapshot;
        const current = shared.snapshot.operation;
        const previous = local.snapshot.operation;
        // A fresh observer may already have confirmed that a draft disappeared
        // while this one was hidden. Keep its missing-ID error separate.
        if (
          !current &&
          previous &&
          kind.canBeDeleted?.(previous) &&
          shared.snapshot.readError instanceof MissingOperationError
        ) {
          return empty;
        }
        if (previous && (!current || compare(previous, current) > 0)) return local.snapshot;
        return shared.snapshot;
      }

      function subscribe(notify: Listener) {
        const latest = getSnapshot();
        if (id === null || latest === empty) {
          local.snapshot = empty;
          if (id !== null) notify();
          return () => {};
        }
        const shared = entries.get(id);
        const needsRead =
          !shared || !shared.snapshot.operation || shared.snapshot.readError !== null;
        const entry = shared ?? local;
        local = entry;
        entries.set(id, entry);
        unsubscribe ??= kind.listen(manager, observe);
        entry.listeners.add(notify);
        if (latest !== entry.snapshot) publish(entry, latest);
        else notify();
        // Reconcile the gap before subscribing, including work prepared by this
        // hook and lifecycle changes while React had the observer hidden.
        if (needsRead && !entry.read?.subscribed) void read(entry, id);

        return () => {
          entry.listeners.delete(notify);
          if (!entry.listeners.size) release(id, entry);
        };
      }

      // Commands may finish before React subscribes (await prepare(); execute())
      // or after this observer leaves while another one still follows the ID.
      function update(operation: T) {
        if (local.snapshot === empty) return;
        // A delayed refresh may return a deleted draft. It cannot seed a new
        // subscription after its original observers have all left.
        const entry = kind.canBeDeleted?.(operation) ? local : (entries.get(operation.id) ?? local);
        apply(entry, operation, true);
      }

      function reread() {
        if (id !== null && local.snapshot !== empty) void read(entries.get(id) ?? local, id);
      }

      return {
        getSnapshot,
        getServerSnapshot: () => initialSnapshot,
        subscribe,
        update,
        reread,
      };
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
