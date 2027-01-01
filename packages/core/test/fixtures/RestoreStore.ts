import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { Repositories } from '../../repositories';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';

/** Start a new Session over the same Wallet, closing the SQLite connection between Sessions. */
export function restoreStore(adapter: 'memory' | 'sqlite') {
  const dir = adapter === 'sqlite' ? mkdtempSync(join(tmpdir(), 'coco-restore-')) : undefined;
  const memory = new MemoryRepositories();
  let database: Database | undefined;
  return {
    async open(): Promise<Repositories> {
      database?.close();
      let repo: Repositories = memory;
      if (dir) {
        database = new Database(join(dir, 'wallet.sqlite'));
        repo = new SqlStorageRepositories({ database: new SqliteDb({ database }) });
      }
      await repo.init();
      return repo;
    },
    close() {
      database?.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}
