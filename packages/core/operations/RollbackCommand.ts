import { OperationStateError } from '../models/Error.ts';
import type { MeltOperation } from './melt/MeltOperation.ts';
import type { SendOperation } from './send/SendOperation.ts';

export type RollbackCommand = 'cancel' | 'reclaim';

/** Check the caller's command against both the initial snapshot and the locked reload. */
export function assertRollbackCommandState(
  operationType: 'send' | 'melt',
  operation: SendOperation | MeltOperation,
  command: RollbackCommand,
): void {
  const expected = command === 'cancel' ? 'prepared' : 'pending';
  if (operation.state === expected) return;
  throw new OperationStateError(
    {
      operationType,
      operationId: operation.id,
      state: operation.state,
      expectedStates: [expected],
    },
    `Cannot ${command} operation in state '${operation.state}'. Expected '${expected}'.`,
  );
}
