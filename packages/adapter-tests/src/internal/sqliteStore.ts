import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TransactionFactory } from '../index.ts';

/** Use a new connection to the same file at each proof or operation recovery boundary. */
export async function createSqliteStore(
  open: (filename: string) => ReturnType<TransactionFactory>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'coco-proofs-'));
  const filename = join(directory, 'wallet.sqlite');
  let store = await open(filename).catch(async (error) => {
    await rm(directory, { recursive: true, force: true });
    throw error;
  });
  return {
    repositories: store.repositories,
    async reopen() {
      await store.dispose();
      store = await open(filename);
      return store.repositories;
    },
    async dispose() {
      try {
        await store.dispose();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
