---
'@cashu/coco-core': minor
---

Reject Mint, Melt, Send, and Receive lifecycle commands for a missing Operation with
`OperationNotFoundError`, and commands unavailable in the Operation's current state with
`OperationStateError`. Both extend `Error`. A Mint or Melt Operation found missing under its lock now reports
`Operation <id> not found`. The state error carries the Operation type, ID, observed state, and
states accepted by the command, including idempotent outcomes. It also reports `quoteState` when
a Melt Quote blocks the command and `unsupportedSendMethod` when the method prevents reclaiming a
pending Send. Cancel and reclaim each recheck their required state under the operation lock.
Preparing a legacy Melt in `init` without a quote ID raises an error identifying the missing quote ID.

Malformed encoded payment requests reject with `PaymentRequestError`, and a missing or unknown
on-chain fee option rejects with `MeltQuoteValidationError`.

Preparing a fixed Mint Quote that has been issued or is already held by a claim rejects with
`MintQuoteClaimConflictError`. A mismatched fixed amount rejects with `MintQuoteValidationError`.
