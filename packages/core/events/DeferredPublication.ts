/** Enqueue a committed event for publication after the owning coordinator releases its locks. */
export type DeferPublication = (publish: () => void) => void;

export function publishOrDefer(publish: () => void, defer?: DeferPublication): void {
  if (defer) defer(publish);
  else publish();
}
