import { useCallback, useInsertionEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { OperationBinding } from './operation-types';
import {
  getInitialOperationFromBinding,
  getInitialOperationIdFromBinding,
  requireCurrentOperationId,
} from './operationHookUtils';
import type { OperationStore } from './operationStore';

/** The hook supplies the first argument and leaves each command's remaining signature intact. */
export type BoundActions<Api, Keys extends keyof Api> = {
  [K in Keys]: Api[K] extends (id: string, ...args: infer Args) => infer Result
    ? (...args: Args) => Result
    : never;
};

/** Selection and command ownership are local even when several hooks observe one record. */
export function useOperation<
  T extends { id: string; state: string },
  Input,
  Prepared extends T,
  Action extends string,
>(
  store: OperationStore<T>,
  binding: OperationBinding<T> | null | undefined,
  create: (input: Input) => Promise<Prepared>,
) {
  const argumentId = getInitialOperationIdFromBinding(binding);
  const selectionForBinding = () => ({
    argumentId,
    observer: store.observer(argumentId, getInitialOperationFromBinding(binding)),
  });
  const [previous, setSelection] = useState(selectionForBinding);

  // Retarget during render so a new ID never renders the previous token.
  let selection = previous;
  if (previous.argumentId !== argumentId) {
    selection = selectionForBinding();
    setSelection(selection);
  }

  type Selection = typeof selection;
  const active = useRef<Selection | null>(null);
  // A child's layout effect can invoke a command before its parent's layout effects.
  // Publish only committed selections, before any such command can target the old ID.
  useInsertionEffect(() => {
    active.current = selection;
    return () => {
      active.current = null;
    };
  }, [selection]);

  const { subscribe, getSnapshot, id } = selection.observer;
  const { operation, readError } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Commands can be chained before React commits, including reset() followed by prepare().
  const select = useCallback((observer: Selection['observer']) => {
    if (!active.current) return;
    active.current = { ...active.current, observer };
    setSelection(active.current);
  }, []);
  const reset = useCallback(() => select(store.observer(null)), [select, store]);

  const [pending, setPending] = useState<'prepare' | Action | null>(null);
  const locked = useRef(false);
  const run = useCallback(
    async <Result>(name: 'prepare' | Action, command: (origin: Selection) => Promise<Result>) => {
      if (!active.current) throw new Error('Cannot start a command on an unmounted operation hook');
      if (locked.current) throw new Error('Operation already in progress');
      locked.current = true;
      setPending(name);
      try {
        return await command(active.current);
      } finally {
        locked.current = false;
        if (active.current) setPending(null);
      }
    },
    [],
  );

  const prepare = useCallback(
    (input: Input) =>
      run('prepare', async (origin) => {
        const { operation, readError } = origin.observer.getSnapshot();
        if (origin.observer.id !== null && (!operation || readError)) {
          throw new Error(
            'Cannot prepare until the selected operation is read. Wait or call reset().',
          );
        }
        if (operation?.state === 'prepared') {
          throw new Error('Cannot replace a prepared operation. Execute, cancel or reset() first.');
        }

        const prepared = await create(input);
        const observer = store.observer(prepared.id, prepared);
        observer.afterCommand(prepared);
        // Returning to the same ID still creates a new selection.
        if (active.current === origin) select(observer);
        return prepared;
      }),
    [create, run, select, store],
  );

  const runBound = useCallback(
    <Result>(
      name: Action,
      command: (id: string) => Promise<Result>,
      record?: (result: Result) => T,
    ) =>
      run(name, async ({ observer }) => {
        const target = requireCurrentOperationId(observer.getSnapshot().operation, name);
        let observed: T | undefined;
        try {
          const result = await command(target);
          observed = record?.(result);
          return result;
        } finally {
          observer.afterCommand(observed);
        }
      }),
    [run],
  );

  return {
    operation,
    readError,
    isLoading: id !== null && !operation && !readError,
    pending,
    prepare,
    reset,
    runBound,
  };
}
