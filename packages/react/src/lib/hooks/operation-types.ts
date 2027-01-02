/** Follow a persisted ID, or provide an operation to display immediately. */
export type OperationBinding<T extends { id: string }> = string | T;

/** The hook supplies the selected ID. All other arguments and the result belong to core. */
type BoundActions<Ops, Action extends keyof Ops> = {
  [Name in Action]: Ops[Name] extends (id: string, ...args: infer Args) => infer Result
    ? (...args: Args) => Result
    : never;
};

/** A shared observation with commands and selection local to this hook. */
export type OperationHookResult<
  Ops extends { get(id: string): Promise<unknown>; prepare: unknown },
  Action extends keyof Ops,
> = BoundActions<Ops, Action> & {
  /** Latest record for the selection, or null before it is available. */
  operation: Awaited<ReturnType<Ops['get']>>;
  /** True only while loading an ID with no record to show. */
  isLoading: boolean;
  /** A failed passive read, shared by observers of the same operation. */
  readError: Error | null;
  /**
   * This selection's last command failure. Starting another command clears it.
   * The command's promise still rejects with the original value.
   */
  actionError: Error | null;
  /** Command running for this selection, independent of other observers. */
  pending: 'prepare' | Action | null;
  /** Create an operation and select it unless the selection changed in the meantime. */
  prepare: Ops['prepare'];
  /** Stop observing locally. Already submitted commands continue. */
  reset(): void;
};
