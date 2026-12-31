import type { Manager, PreparedSendOperation, SendOperation } from '@cashu/coco-core';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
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

// An object binding or a freshly prepared Send is available before React subscribes.
type Selection = { id: string; initialRecord: SendOperation | null };

function initialSelection(binding?: OperationBinding<SendOperation> | null): Selection | null {
  const id = getInitialOperationIdFromBinding(binding);
  return id === null ? null : { id, initialRecord: getInitialOperationFromBinding(binding) };
}

/** Follow one Send. Observers on the same Manager share its record, while actions and reset are local. */
export function useSendOperation(
  initialBinding?: OperationBinding<SendOperation> | null,
): UseSendOperationResult {
  const manager = useManager();
  const store = getSendStore(manager);
  const {
    currentOperation: selection,
    getCurrentOperation: getSelection,
    replaceCurrentOperation: select,
    executeResult,
    status,
    error,
    replaceExecuteResult,
    runStatefulAction,
    runHydration,
    reset,
  } = useOperationHookState<Selection, SendOperationExecuteResult>(
    initialSelection(initialBinding),
  );

  // Carry only the selected ID across sessions, including an ID selected by prepare().
  const owner = useRef(manager);
  const changedManager = owner.current !== manager;
  const id = selection?.id ?? null;
  const initialRecord = changedManager ? null : (selection?.initialRecord ?? null);
  useLayoutEffect(() => {
    if (owner.current === manager) return;
    owner.current = manager;
    reset();
    if (id !== null) {
      // A peer may still be reading a snapshot taken before the other session wrote.
      // Invalidate before passive effects so returning observers share one fresh read.
      store.invalidateRead(id);
      select({ id, initialRecord: null });
    }
  }, [manager, reset, select, id, store]);

  const { subscribe, getSnapshot } = useMemo(
    () => store.observer(id, initialRecord),
    [id, initialRecord, store],
  );
  const currentOperation = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (id === null || initialRecord || getSelection()?.id !== id) return;
    void runHydration(id, {
      read: () => store.hydrate(id),
      onFailed: () => {
        if (!store.getSnapshot(id)) select(null);
      },
    });
  }, [getSelection, id, runHydration, initialRecord, select, store]);

  const prepare = useCallback(
    async (input: SendOperationPrepareInput): Promise<PreparedSendOperation> => {
      if (owner.current !== manager) throw new Error('The active Manager has changed');
      requireUnboundOperationCreation(getSelection()?.id ?? null, 'prepare');
      return runStatefulAction(
        async () => {
          const operation = await manager.ops.send.prepare(input);
          store.observe(operation);
          return operation;
        },
        (operation) =>
          select({ id: operation.id, initialRecord: operation }, { clearExecuteResult: true }),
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
      const record =
        bound && owner.current === manager
          ? store.getSnapshot(bound.id, bound.initialRecord)
          : null;
      const target = requireCurrentOperationId(record, name);
      const { result } = await runStatefulAction(
        async () => {
          const outcome = await action(target);
          // The caller can reset or leave while other observers still need the result.
          store.observe(outcome.operation);
          return outcome;
        },
        (outcome) => {
          // A caller can await prepare() and immediately execute() before React commits.
          if (!store.getSnapshot(target)) select({ id: target, initialRecord: outcome.operation });
          onSuccess?.(outcome.result);
        },
      );
      return result;
    },
    [getSelection, manager, runStatefulAction, select, store],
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
    executeResult: changedManager ? null : executeResult,
    status: changedManager ? 'idle' : status,
    error: changedManager ? null : error,
    isLoading: !changedManager && status === 'loading',
    isError: !changedManager && status === 'error',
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
