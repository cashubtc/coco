import type { Manager } from '@cashu/coco-core';
import { useState } from 'react';

/** A custom ManagerCtx can start unready. Once supplied, the Manager is fixed for this mount. */
export function useManagerIdentity(manager: Manager | null) {
  const [initial, setInitial] = useState(manager);
  if (initial === manager) return;
  if (initial === null) {
    setInitial(manager);
    return;
  }
  throw new Error(
    'Cannot replace the Manager in place. Remount the provider with a new React key.',
  );
}
