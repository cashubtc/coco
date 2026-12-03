import { OperationStateError } from '../models/Error.ts';
import type { MeltOperation } from './melt/MeltOperation.ts';
import type { ReceiveOperation } from './receive/ReceiveOperation.ts';
import type { SendOperation } from './send/SendOperation.ts';

export function assertPreparedForExecute(
  operationType: 'send' | 'receive' | 'melt',
  operation: SendOperation | ReceiveOperation | MeltOperation,
): asserts operation is Extract<typeof operation, { state: 'prepared' }> {
  if (operation.state === 'prepared') return;
  throw new OperationStateError(
    {
      operationType,
      operationId: operation.id,
      state: operation.state,
      expectedStates: ['prepared'],
    },
    `Cannot execute operation in state '${operation.state}'. Expected 'prepared'.`,
  );
}
