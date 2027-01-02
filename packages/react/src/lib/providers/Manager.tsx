import type { Manager } from '@cashu/coco-core';
import { useMemo } from 'react';
import { ManagerCtx, useManagerContext } from '../contexts/ManagerContext';

const managerKeys = new WeakMap<Manager, number>();
let nextManagerKey = 0;

function getManagerKey(manager: Manager): number {
  let key = managerKeys.get(manager);
  if (key === undefined) {
    key = nextManagerKey++;
    managerKeys.set(manager, key);
  }
  return key;
}

/**
 * Renders children only when manager is initialized.
 * Optionally accepts a fallback (e.g., spinner or null) while initializing,
 * and an errorFallback for error state.
 */
export const ManagerGate = ({
  children,
  fallback = null,
  errorFallback = null,
}: {
  children: React.ReactNode;
  fallback?: React.ReactNode;
  errorFallback?: React.ReactNode;
}) => {
  const { manager, ready, error } = useManagerContext();
  if (error) return <>{errorFallback}</>;
  if (!ready || !manager) return <>{fallback}</>;
  return <>{children}</>;
};

/** Scope child state to one Manager instance. Replacing it remounts the entire subtree. */
export const ManagerProvider = ({
  manager,
  children,
}: {
  manager: Manager;
  children: React.ReactNode;
}) => {
  const value = useMemo(
    () => ({
      manager,
      ready: true,
      error: null,
      waitUntilReady: () => Promise.resolve(manager),
    }),
    [manager],
  );
  return (
    <ManagerCtx.Provider key={getManagerKey(manager)} value={value}>
      {children}
    </ManagerCtx.Provider>
  );
};
