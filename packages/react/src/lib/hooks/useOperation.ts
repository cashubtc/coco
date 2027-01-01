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
  function fromBinding() {
    const selection: Selection = {
      observer: store.observer(bindingId, typeof binding === 'string' ? null : (binding ?? null)),
      pending: null,
    };
    return { bindingId, selection, active: { current: selection } };
  }

  // Retarget during render so even a child's layout effect gets commands for
  // the new ID. An abandoned render can't change the active binding.
  const [state, setState] = useState(fromBinding);
  const target = state.bindingId === bindingId ? state : fromBinding();
  if (state !== target) setState(target);
  const { active, selection } = target;

  // Commands can be chained before React commits, e.g. await prepare(); execute().
  // Keep the synchronous lock with its binding, including across A -> B -> A.
  const select = useCallback(
    (next: Selection) => {
      active.current = next;
      setState((previous) =>
        previous.active === active ? { ...previous, selection: next } : previous,
      );
    },
    [active],
  );

  const run = useCallback(
    async <Result>(name: Command, action: (running: Selection) => Promise<Result>) => {
      const previous = active.current;
      if (previous.pending !== null) throw new Error('Operation already in progress');
      const running = { ...previous, pending: name };
      select(running);
      try {
        return await action(running);
      } finally {
        if (active.current === running) select(previous);
      }
    },
    [active, select],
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
        if (active.current === running) {
          select({
            observer: store.observer(operation.id, operation),
            pending: null,
          });
        }
        return operation;
      }),
    [active, ops, run, select, store],
  );

  const actions = useMemo(
    () =>
      bindActions(
        ops,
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
            }),
      ),
    [bindActions, ops, run],
  );

  const { subscribe, getSnapshot } = selection.observer;
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...snapshot, pending: selection.pending, prepare, reset, ...actions };
}
