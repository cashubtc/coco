import type { Manager, MintOperation } from '@cashu/coco-core';
import { useManager } from '../contexts/ManagerContext';
import type { OperationBinding, OperationHookResult } from './operation-types';
import { createOperationStore } from './operationStore';
import { useOperation, type BindAction } from './useOperation';

type MintOps = Manager['ops']['mint'];
type Action = 'execute' | 'checkPayment' | 'refresh' | 'finalize';

export type MintOperationPrepareInput = Parameters<MintOps['prepare']>[0];
export type MintOperationPrepareResult = Awaited<ReturnType<MintOps['prepare']>>;
export type MintOperationExecuteResult = Awaited<ReturnType<MintOps['execute']>>;
export type MintOperationCheckPaymentResult = Awaited<ReturnType<MintOps['checkPayment']>>;
export type MintOperationFinalizeResult = Awaited<ReturnType<MintOps['finalize']>>;
export type UseMintOperationResult = OperationHookResult<MintOps, Action>;

const getStore = createOperationStore<MintOperation>({
  order: 'updatedAt',
  read: (manager, id) => manager.ops.mint.get(id),
  listen(manager, observe) {
    const events = [
      'mint-op:pending',
      'mint-op:executing',
      'mint-op:finalized',
      'mint-op:failed',
    ] as const;
    const off = events.map((event) => manager.on(event, ({ operation }) => observe(operation)));
    return () => off.forEach((unsubscribe) => unsubscribe());
  },
});

function bindActions(ops: MintOps, bind: BindAction<MintOperation, Action>) {
  return {
    execute: bind('execute', ops.execute, { record: (operation) => operation }),
    checkPayment: bind('checkPayment', ops.checkPayment),
    refresh: bind('refresh', ops.refresh, { record: (operation) => operation }),
    finalize: bind('finalize', ops.finalize, { record: (operation) => operation }),
  };
}

/** Follow a Mint by ID or record, or start unbound and call prepare(). */
export function useMintOperation(
  binding?: OperationBinding<MintOperation> | null,
): UseMintOperationResult {
  const manager = useManager();
  return useOperation(binding, getStore(manager), manager.ops.mint, bindActions);
}
