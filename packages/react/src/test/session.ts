import { initializeCoco, type CocoConfig } from '@cashu/coco-core';

export function sessionConfig(repo: CocoConfig['repo'], seed: Uint8Array): CocoConfig {
  return {
    repo,
    seedGetter: async () => seed,
    watchers: {
      mintOperationWatcher: { disabled: true },
      proofStateWatcher: { disabled: true },
      meltQuoteWatcher: { disabled: true },
    },
    processors: {
      mintOperationProcessor: { disabled: true },
      meltSettlementProcessor: { disabled: true },
      mintSwapOperationProcessor: { disabled: true },
    },
  };
}

export function openSession(repo: CocoConfig['repo'], seed: Uint8Array) {
  return initializeCoco(sessionConfig(repo, seed));
}
