import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import type { OperationBinding } from './operation-types';
import type { OperationRecord, OperationStore } from './operationStore';

export type BindAction<T, Name extends string> = <Args extends unknown[], Result>(
  name: Name,
  command: (id: string, ...args: Args) => Promise<Result>,
  options?: {
    record?: (result: Result) => T;
    deletes?: (operation: T) => boolean;
  },
) => (...args: Args) => Promise<Result>;

/** A change of binding ID starts a fresh selection. A local reset or prepare
 * persists across rerenders until the caller supplies a different ID. */
export function useOperation<
  T extends OperationRecord,
  Input,
  Prepared extends T,
  Ops,
  Actions extends object,
>(
  binding: OperationBinding<T> | null | undefined,
  store: OperationStore<T>,
  ops: Ops & { prepare(input: Input): Promise<Prepared> },
  bindActions: (ops: Ops, bind: BindAction<T, keyof Actions & string>) => Actions,
) {
  type Command = 'prepare' | (keyof Actions & string);
  type Selection = {
    observer: ReturnType<typeof store.observer>;
    pending: Command | null;
  };
  const bindingId = typeof binding === 'string' ? binding : (binding?.id ?? null);
  // Local to this binding. Both the lock and the observer change synchronously
  // so commands can be chained before React commits (await prepare(); execute()).
  function fromBinding() {
    let selection: Selection = {
      observer: store.observer(bindingId, typeof binding === 'string' ? null : (binding ?? null)),
      pending: null,
    };
    let notify: (() => void) | undefined;
    return {
      bindingId,
      store,
      getSelection: () => selection,
      select(next: Selection) {
        selection = next;
        notify?.();
      },
      subscribe(listener: () => void) {
        notify = listener;
        return () => {
          notify = undefined;
        };
      },
    };
  }

  // Retarget during render so a child layout effect sees the new ID. Command
  // updates stay out of this state queue, even when React replays a transition.
  const [state, setState] = useState(fromBinding);
  const target = state.bindingId === bindingId && state.store === store ? state : fromBinding();
  if (state !== target) setState(target);
  const { getSelection, select } = target;
  const selection = useSyncExternalStore(target.subscribe, getSelection, getSelection);

  const run = useCallback(
    async <Result>(name: Command, action: (running: Selection) => Promise<Result>) => {
      const previous = getSelection();
      if (previous.pending !== null) throw new Error('Operation already in progress');
      const running = { ...previous, pending: name };
      select(running);
      try {
        return await action(running);
      } finally {
        if (getSelection() === running) select(previous);
      }
    },
    [getSelection, select],
  );

  const reset = useCallback(() => {
    select({
      observer: store.observer(null, null),
      pending: null,
    });
  }, [select, store]);

  const prepare = useCallback(
    (input: Input) =>
      run('prepare', async (running) => {
        const operation = await ops.prepare(input);
        store.observe(operation);
        if (getSelection() === running) {
          select({
            observer: store.observer(operation.id, operation),
            pending: null,
          });
        }
        return operation;
      }),
    [getSelection, ops, run, select, store],
  );

  const actions = useMemo(() => {
    const bind: BindAction<T, keyof Actions & string> =
      (name, command, options) =>
      (...args) =>
        run(name, async ({ observer }) => {
          const operation = observer.getSnapshot().operation;
          if (!operation) throw new Error(`No current operation available for ${name}`);

          // Settle against the original observer even if the caller moves on.
          // Passive reads never delay or replace the command's own outcome.
          try {
            const result = await command.call(ops, operation.id, ...args);
            if (options?.record) observer.update(options.record(result));
            else observer.reread(options?.deletes?.(operation));
            return result;
          } catch (error) {
            observer.reread();
            throw error;
          }
        });
    return bindActions(ops, bind);
  }, [bindActions, ops, run]);

  const { subscribe, getSnapshot } = selection.observer;
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...snapshot, pending: selection.pending, prepare, reset, ...actions };
}
