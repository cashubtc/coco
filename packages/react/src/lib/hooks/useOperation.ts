import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { OperationBinding } from './operation-types';
import {
  normalizeOperationError,
  type OperationRecord,
  type OperationStore,
} from './operationStore';

export type BindAction<T, Name extends string> = <Args extends unknown[], Result>(
  name: Name,
  command: (id: string, ...args: Args) => Promise<Result>,
  record?: (result: Result) => T,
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
    actionError: Error | null;
  };
  const bindingId = typeof binding === 'string' ? binding : (binding?.id ?? null);
  // Local to this binding. Both the lock and the observer change synchronously
  // so commands can be chained before React commits (await prepare(); execute()).
  function fromBinding() {
    let selection: Selection = {
      observer: store.observer(bindingId, typeof binding === 'string' ? null : (binding ?? null)),
      pending: null,
      actionError: null,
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
        // Check for a command that settled between render and reconnection.
        listener();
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

  // A command started on mount or reveal can fail before React subscribes.
  // Only the committed binding should display its failure.
  const active = useRef<typeof target | null>(null);
  useLayoutEffect(() => {
    active.current = target;
    return () => {
      active.current = null;
    };
  }, [target]);

  const run = useCallback(
    async <Result>(name: Command, action: (running: Selection) => Promise<Result>) => {
      const { observer, pending } = getSelection();
      if (pending !== null) throw new Error('Operation already in progress');
      const running = { observer, pending: name, actionError: null };
      select(running);
      let actionError: Error | null = null;
      try {
        return await action(running);
      } catch (error) {
        if (active.current?.getSelection() === running) {
          actionError = normalizeOperationError(error);
        }
        throw error;
      } finally {
        if (getSelection() === running) select({ observer, pending: null, actionError });
      }
    },
    [getSelection, select],
  );

  const reset = useCallback(() => {
    select({
      observer: store.observer(null, null),
      pending: null,
      actionError: null,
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
            actionError: null,
          });
        }
        return operation;
      }),
    [getSelection, ops, run, select, store],
  );

  const actions = useMemo(() => {
    const bind: BindAction<T, keyof Actions & string> =
      (name, command, record) =>
      (...args) =>
        run(name, async ({ observer }) => {
          const operation = observer.getSnapshot().operation;
          if (!operation) throw new Error(`No current operation available for ${name}`);

          // Settle against the original observer even if the caller moves on.
          // Passive reads never delay or replace the command's own outcome.
          try {
            const result = await command.call(ops, operation.id, ...args);
            if (record) observer.update(record(result));
            else observer.reread();
            return result;
          } catch (error) {
            observer.reread();
            throw error;
          }
        });
    return bindActions(ops, bind);
  }, [bindActions, ops, run]);

  const { subscribe, getSnapshot, getServerSnapshot } = selection.observer;
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const { pending, actionError } = selection;
  return { ...snapshot, pending, actionError, prepare, reset, ...actions };
}
