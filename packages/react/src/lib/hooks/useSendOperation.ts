import type { Manager, PreparedSendOperation, SendOperation } from '@cashu/coco-core';
import { useCallback, useMemo } from 'react';
import { useManager } from '../contexts/ManagerContext';
import type { OperationBinding } from './operation-types';
import { createOperationStore } from './operationStore';
import { type BoundActions, useOperation } from './useOperation';

type SendOps = Manager['ops']['send'];
type SendActions = BoundActions<SendOps, 'execute' | 'refresh' | 'cancel' | 'reclaim' | 'finalize'>;

export type SendOperationPrepareInput = Parameters<SendOps['prepare']>[0];
export type SendOperationExecuteResult = Awaited<ReturnType<SendOps['execute']>>;

/** Commands reject at the call site. Only failures reading the selection appear in readError. */
export interface UseSendOperationResult extends SendActions {
  /** Latest record observed on this Manager, shared by observers of the same ID. */
  operation: SendOperation | null;
  /** Command running on this hook, even after reset or a change of selection. */
  pending: 'prepare' | keyof SendActions | null;
  /** The selected ID is loading for the first time and has no record to display. */
  isLoading: boolean;
  /** A failed read can leave a cached operation visible. */
  readError: Error | null;
  /** Reserve inputs and select the new Send if the selection has not changed. */
  prepare: SendOps['prepare'];
  /** Clear this selection without cancelling the Send or interrupting a command. */
  reset(): void;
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

/**
 * Follow a Send by ID or by an operation from this Coco Session.
 * Change the ID to select a different Send. After a provider remount, resume by ID.
 */
export function useSendOperation(
  binding?: OperationBinding<SendOperation> | null,
): UseSendOperationResult {
  const manager = useManager();
  const api = manager.ops.send;
  const create = useCallback((input: SendOperationPrepareInput) => api.prepare(input), [api]);
  const { runBound, ...state } = useOperation<
    SendOperation,
    SendOperationPrepareInput,
    PreparedSendOperation,
    keyof SendActions
  >(getSendStore(manager), binding, create);

  const actions = useMemo<SendActions>(
    () => ({
      execute: (...args) =>
        runBound(
          'execute',
          (id) => api.execute(id, ...args),
          (result) => result.operation,
        ),
      refresh: (...args) =>
        runBound(
          'refresh',
          (id) => api.refresh(id, ...args),
          (record) => record,
        ),
      cancel: (...args) => runBound('cancel', (id) => api.cancel(id, ...args)),
      reclaim: (...args) => runBound('reclaim', (id) => api.reclaim(id, ...args)),
      finalize: (...args) => runBound('finalize', (id) => api.finalize(id, ...args)),
    }),
    [api, runBound],
  );

  return { ...state, ...actions };
}
