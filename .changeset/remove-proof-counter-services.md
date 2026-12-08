---
'@cashu/coco-core': major
---

Remove `ProofService` and `CounterService` from core and the plugin API. Plugins get no direct proof
or counter authority (ADR-0015).

- Removed the `ProofService` and `CounterService` classes and their exports, including
  `selectProofsToSend`, `calculateSendAmountWithFees`, `unblindAndSaveChangeProofs`,
  `recoverProofsFromOutputData`, `createOutputsAndIncrementCounters`, `createBlankOutputs`,
  `checkInflightProofs`, the balance readers, and every proof write method.
- Removed the `proofService` and `counterService` plugin `ServiceMap` keys.
- Plugins read balances through `ctx.wallet.balances`.
- The `WalletApi` constructor no longer accepts a `ProofService` and requires `BalanceQueries`:
  `new WalletApi(mintService, walletService, walletRestoreService, receiveOperationService,
tokenService, balanceQueries, logger?)`.

Migrate value movement to `ctx.ops` and balance reads to `ctx.wallet.balances`. Coco owns
Output Counter allocation. No persistence migration is needed.
