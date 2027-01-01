import type { Manager, ReceiveOperation } from '@cashu/coco-core';
import { useManager } from '../contexts/ManagerContext';
import type { OperationBinding, OperationHookResult } from './operation-types';
import { createOperationStore } from './operationStore';
import { useOperation, type BindAction } from './useOperation';

type ReceiveOps = Manager['ops']['receive'];
type Action = 'execute' | 'refresh' | 'cancel';

export type ReceiveOperationPrepareInput = Parameters<ReceiveOps['prepare']>[0];
export type ReceiveOperationPrepareResult = Awaited<ReturnType<ReceiveOps['prepare']>>;
export type ReceiveOperationExecuteResult = Awaited<ReturnType<ReceiveOps['execute']>>;
export type UseReceiveOperationResult = OperationHookResult<ReceiveOps, Action>;

const getStore = createOperationStore<ReceiveOperation>({
  order: 'revision',
  read: (manager, id) => manager.ops.receive.get(id),
  listen(manager, observe) {
    const events = [
      'receive-op:prepared',
      'receive-op:finalized',
      'receive-op:rolled-back',
    ] as const;
    const off = events.map((event) => manager.on(event, ({ operation }) => observe(operation)));
    return () => off.forEach((unsubscribe) => unsubscribe());
  },
});

function bindActions(ops: ReceiveOps, bind: BindAction<ReceiveOperation, Action>) {
  return {
    execute: bind('execute', ops.execute, { record: (operation) => operation }),
    refresh: bind('refresh', ops.refresh, { record: (operation) => operation }),
    cancel: bind('cancel', ops.cancel, { deletes: (operation) => operation.state === 'init' }),
  };
}

/** Follow a Receive by ID or record, or start unbound and call prepare(). */
export function useReceiveOperation(
  binding?: OperationBinding<ReceiveOperation> | null,
): UseReceiveOperationResult {
  const manager = useManager();
  return useOperation(binding, getStore(manager), manager.ops.receive, bindActions);
}
