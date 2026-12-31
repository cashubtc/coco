import type { Manager } from '@cashu/coco-core';
import { useMemo } from 'react';
import { ManagerCtx, useManagerContext } from '../contexts/ManagerContext';
import { useManagerIdentity } from '../contexts/useManagerIdentity';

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

/** Expose one app-owned Manager. Use a new React key when changing Coco Sessions. */
export const ManagerProvider = ({
  manager,
  children,
}: {
  manager: Manager;
  children: React.ReactNode;
}) => {
  useManagerIdentity(manager);
  const value = useMemo(
    () => ({
      manager,
      ready: true,
      error: null,
      waitUntilReady: () => Promise.resolve(manager),
    }),
    [manager],
  );
  return <ManagerCtx.Provider value={value}>{children}</ManagerCtx.Provider>;
};
