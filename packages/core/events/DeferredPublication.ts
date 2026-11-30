/** Enqueue a committed event for publication after the owning coordinator releases its locks. */
export type DeferPublication = (publish: () => Promise<void>) => void;

export async function publishOrDefer(
  publish: () => Promise<void>,
  defer?: DeferPublication,
): Promise<void> {
  if (defer) defer(publish);
  else await publish();
}

/** Deliver queued events in registration order after the coordinator releases its lock. */
export async function publishDeferred(
  publications: readonly (() => Promise<void>)[],
): Promise<void> {
  for (const publish of publications) await publish();
}
