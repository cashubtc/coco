import { MintOperationError } from '../../../models/Error.ts';

/** Quote already issued, outputs already signed, or the legacy code for signed outputs. */
export function isAlreadyIssuedError(error: unknown): boolean {
  return (
    error instanceof MintOperationError &&
    (error.code === 20002 || error.code === 11003 || error.code === 10002)
  );
}

/** A rejected replay signature can also mean the first submission moved the signing position. */
export function shouldRestoreAfterMintRetry(error: unknown): boolean {
  return (
    isAlreadyIssuedError(error) || (error instanceof MintOperationError && error.code === 20008)
  );
}
