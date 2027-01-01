import type { Manager, MeltOperation } from '@cashu/coco-core';
import { useManager } from '../contexts/ManagerContext';
import type { OperationBinding, OperationHookResult } from './operation-types';
import { createOperationStore } from './operationStore';
import { useOperation, type BindAction } from './useOperation';

type MeltOps = Manager['ops']['melt'];
type Action = 'execute' | 'refresh' | 'cancel' | 'reclaim' | 'finalize';

export type MeltOperationPrepareInput = Parameters<MeltOps['prepare']>[0];
export type MeltOperationPrepareResult = Awaited<ReturnType<MeltOps['prepare']>>;
export type MeltOperationExecuteResult = Awaited<ReturnType<MeltOps['execute']>>;
export type UseMeltOperationResult = OperationHookResult<MeltOps, Action>;

const getStore = createOperationStore<MeltOperation>({
  order: 'updatedAt',
  read: (manager, id) => manager.ops.melt.get(id),
  listen(manager, observe) {
    const events = [
      'melt-op:prepared',
      'melt-op:pending',
      'melt-op:finalized',
      'melt-op:rolled-back',
    ] as const;
    const off = events.map((event) => manager.on(event, ({ operation }) => observe(operation)));
    return () => off.forEach((unsubscribe) => unsubscribe());
  },
});

function bindActions(ops: MeltOps, bind: BindAction<MeltOperation, Action>) {
  return {
    execute: bind('execute', ops.execute, { record: (operation) => operation }),
    refresh: bind('refresh', ops.refresh, { record: (operation) => operation }),
    cancel: bind('cancel', ops.cancel),
    reclaim: bind('reclaim', ops.reclaim),
    finalize: bind('finalize', ops.finalize),
  };
}

/** Follow a Melt by ID or record, or start unbound and call prepare(). */
export function useMeltOperation(
  binding?: OperationBinding<MeltOperation> | null,
): UseMeltOperationResult {
  const manager = useManager();
  return useOperation(binding, getStore(manager), manager.ops.melt, bindActions);
}
