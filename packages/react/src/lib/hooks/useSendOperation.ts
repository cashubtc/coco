import type { Manager, SendOperation } from '@cashu/coco-core';
import { useManager } from '../contexts/ManagerContext';
import type { OperationBinding, OperationHookResult } from './operation-types';
import { createOperationStore } from './operationStore';
import { useOperation, type BindAction } from './useOperation';

type SendOps = Manager['ops']['send'];
type Action = 'execute' | 'refresh' | 'cancel' | 'reclaim' | 'finalize';

export type SendOperationPrepareInput = Parameters<SendOps['prepare']>[0];
export type SendOperationExecuteResult = Awaited<ReturnType<SendOps['execute']>>;
export type UseSendOperationResult = OperationHookResult<SendOps, Action>;

const getStore = createOperationStore<SendOperation>({
  order: 'revision',
  read: (manager, id) => manager.ops.send.get(id),
  listen(manager, observe) {
    const events = ['send:prepared', 'send:pending', 'send:finalized', 'send:rolled-back'] as const;
    const off = events.map((event) => manager.on(event, ({ operation }) => observe(operation)));
    return () => off.forEach((unsubscribe) => unsubscribe());
  },
});

function bindActions(ops: SendOps, bind: BindAction<SendOperation, Action>) {
  return {
    execute: bind('execute', ops.execute, { record: (result) => result.operation }),
    refresh: bind('refresh', ops.refresh, { record: (operation) => operation }),
    cancel: bind('cancel', ops.cancel),
    reclaim: bind('reclaim', ops.reclaim),
    finalize: bind('finalize', ops.finalize),
  };
}

/** Follow a Send by ID or record, or start unbound and call prepare(). */
export function useSendOperation(
  binding?: OperationBinding<SendOperation> | null,
): UseSendOperationResult {
  const manager = useManager();
  return useOperation(binding, getStore(manager), manager.ops.send, bindActions);
}
