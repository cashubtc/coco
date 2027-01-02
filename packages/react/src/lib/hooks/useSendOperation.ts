import type { Manager, PreparedSendOperation, SendOperation } from '@cashu/coco-core';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { useManager } from '../contexts/ManagerContext';
import type { OperationBinding, OperationHookResult } from './operation-types';
import {
  getInitialOperationIdFromBinding,
  getInitialOperationFromBinding,
  requireCurrentOperationId,
  requireOperation,
  requireUnboundOperationCreation,
  useOperationHookState,
} from './operationHookUtils';
import { createOperationStore } from './operationStore';

type SendOps = Manager['ops']['send'];

export type SendOperationPrepareInput = Parameters<SendOps['prepare']>[0];
export type SendOperationExecuteResult = Awaited<ReturnType<SendOps['execute']>>;

export interface UseSendOperationResult extends OperationHookResult<
  SendOperation,
  SendOperationExecuteResult
> {
  prepare(input: SendOperationPrepareInput): Promise<PreparedSendOperation>;
  execute(): Promise<SendOperationExecuteResult>;
  cancel(): Promise<void>;
  reclaim(): Promise<void>;
  finalize(): Promise<void>;
  listPrepared(): Promise<PreparedSendOperation[]>;
  listInFlight(): Promise<SendOperation[]>;
}

const getSendStore = createOperationStore<SendOperation>({
  read: (manager, id) => manager.ops.send.get(id),
  listen(manager, observe) {
    const events = ['send:prepared', 'send:pending', 'send:finalized', 'send:rolled-back'] as const;
    const off = events.map((event) => manager.on(event, ({ operation }) => observe(operation)));
    return () => off.forEach((unsubscribe) => unsubscribe());
  },
  compare(next, previous) {
    return (next.revision ?? 0) - (previous.revision ?? 0) || next.updatedAt - previous.updatedAt;
  },
});

type Selection = {
  id: string;
  observer: ReturnType<ReturnType<typeof getSendStore>['observer']>;
};

/** Follow one Send. Observers on the same Manager share its record, while actions and reset are local. */
export function useSendOperation(
  initialBinding?: OperationBinding<SendOperation> | null,
): UseSendOperationResult {
  const manager = useManager();
  const store = getSendStore(manager);
  const [initial] = useState(() => {
    const id = getInitialOperationIdFromBinding(initialBinding);
    return id === null
      ? null
      : {
          id,
          byId: typeof initialBinding === 'string',
          observer: store.observer(id, getInitialOperationFromBinding(initialBinding)),
        };
  });
  const {
    currentOperation: selection,
    getCurrentOperation: getSelection,
    replaceCurrentOperation: select,
    executeResult,
    status: actionStatus,
    error: actionError,
    replaceExecuteResult,
    runStatefulAction,
    reset,
  } = useOperationHookState<Selection, SendOperationExecuteResult>(initial);

  const unbound = useMemo(() => store.observer(null, null), [store]);
  const { subscribe, getSnapshot } = selection?.observer ?? unbound;
  const {
    operation: currentOperation,
    isLoading,
    readError,
  } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Expose the shared first read through the existing Send status fields.
  let status = actionStatus;
  if (actionStatus === 'idle') {
    if (isLoading) status = 'loading';
    else if (readError) status = 'error';
    else if (selection && initial?.byId) status = 'success';
  }

  const prepare = useCallback(
    async (input: SendOperationPrepareInput): Promise<PreparedSendOperation> => {
      const bound = getSelection();
      if (bound) {
        const { operation, readError } = bound.observer.getSnapshot();
        if (operation || !readError) requireUnboundOperationCreation(bound.id, 'prepare');
      }
      return runStatefulAction(
        async () => {
          const operation = await manager.ops.send.prepare(input);
          store.observe(operation);
          return operation;
        },
        (operation) =>
          select(
            { id: operation.id, observer: store.observer(operation.id, operation) },
            { clearExecuteResult: true },
          ),
      );
    },
    [getSelection, manager, runStatefulAction, select, store],
  );

  const runBoundAction = useCallback(
    async <T>(
      name: string,
      action: (id: string) => Promise<{ operation: SendOperation; result: T }>,
      onSuccess?: (result: T) => void,
    ): Promise<T> => {
      const bound = getSelection();
      const target = requireCurrentOperationId(
        bound?.observer.getSnapshot().operation ?? null,
        name,
      );
      const { result } = await runStatefulAction(
        async () => {
          const outcome = await action(target);
          // The caller can reset or leave while other observers still need the result.
          bound?.observer.update(outcome.operation);
          return outcome;
        },
        (outcome) => onSuccess?.(outcome.result),
      );
      return result;
    },
    [getSelection, runStatefulAction],
  );

  const refresh = useCallback(
    () =>
      runBoundAction('refresh', async (id) => {
        const operation = await manager.ops.send.refresh(id);
        return { operation, result: operation };
      }),
    [manager, runBoundAction],
  );

  const execute = useCallback(
    () =>
      runBoundAction(
        'execute',
        async (id) => {
          const result = await manager.ops.send.execute(id);
          return { operation: result.operation, result };
        },
        replaceExecuteResult,
      ),
    [manager, replaceExecuteResult, runBoundAction],
  );

  const runAndReload = useCallback(
    (name: 'cancel' | 'reclaim' | 'finalize') =>
      runBoundAction(
        name,
        async (id) => {
          await manager.ops.send[name](id);
          const operation = await requireOperation((key) => manager.ops.send.get(key), id);
          return { operation, result: undefined };
        },
        () => {
          if (name !== 'finalize') replaceExecuteResult(null);
        },
      ),
    [manager, replaceExecuteResult, runBoundAction],
  );

  const cancel = useCallback(() => runAndReload('cancel'), [runAndReload]);
  const reclaim = useCallback(() => runAndReload('reclaim'), [runAndReload]);
  const finalize = useCallback(() => runAndReload('finalize'), [runAndReload]);
  const listPrepared = useCallback(() => manager.ops.send.listPrepared(), [manager]);
  const listInFlight = useCallback(() => manager.ops.send.listInFlight(), [manager]);

  return {
    currentOperation,
    executeResult,
    status,
    error: actionStatus === 'idle' ? readError : actionError,
    isLoading: status === 'loading',
    isError: status === 'error',
    prepare,
    refresh,
    execute,
    cancel,
    reclaim,
    finalize,
    listPrepared,
    listInFlight,
    reset,
  };
}
