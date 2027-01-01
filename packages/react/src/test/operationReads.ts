import type {
  MemoryRepositories,
  SendOperation,
  ReceiveOperation,
  MintOperation,
  MeltOperation,
} from '@cashu/coco-core';
import { vi } from 'vitest';
import { createDeferred } from './testUtils';

type Operation = SendOperation | ReceiveOperation | MintOperation | MeltOperation;
type Kind = 'send' | 'receive' | 'mint' | 'melt';

/** Intercept public reads without changing the snapshots used in transactions. */
export function interceptOperationReads<K extends Kind>(repo: MemoryRepositories, kind: K) {
  const key = `${kind}OperationRepository` as const;
  const storage = repo[key];
  const read = (id: string): Promise<Operation | null> => storage.getById(id);
  const get = vi.fn(read);
  repo[key] = new Proxy(storage, {
    get: (target, key) => (key === 'getById' ? get : Reflect.get(target, key)),
  });

  function delayRead() {
    const started = createDeferred<void>();
    const gate = createDeferred<void>();
    get.mockImplementationOnce(async (id: string) => {
      // Defer delivery after releasing the read lock so later writes can commit.
      const snapshot = await read(id);
      started.resolve();
      await gate.promise;
      return snapshot;
    });
    return { started: started.promise, release: gate.resolve, reject: gate.reject };
  }

  return { read, get, delayRead };
}
