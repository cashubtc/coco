import { MintOperationError } from '../models/Error.ts';

/** Whether a mint rejected a request for its keyset: NUT-00 reserves 12000 to 12999 for this. */
export function isKeysetRejection(error: unknown): error is MintOperationError {
  return (
    error instanceof MintOperationError &&
    Number.isFinite(error.code) &&
    error.code >= 12000 &&
    error.code < 13000
  );
}
