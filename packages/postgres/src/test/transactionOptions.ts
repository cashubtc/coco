import type { PostgresTransactionOptions } from '../database.ts';

export function transactionOptions(options: PostgresTransactionOptions = {}): string {
  const { isolationLevel, readOnly } = options;
  return [
    isolationLevel && `ISOLATION LEVEL ${isolationLevel.toUpperCase()}`,
    readOnly === undefined ? undefined : readOnly ? 'READ ONLY' : 'READ WRITE',
  ]
    .filter(Boolean)
    .join(' ');
}
