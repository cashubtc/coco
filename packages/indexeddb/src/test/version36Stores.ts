// Versions 36 and 37 shared these stores and indexes. Freeze them for upgrade tests.
export const version36Stores = {
  coco_cashu_mints: '&mintUrl, name, updatedAt, trusted',
  coco_cashu_keysets: '&[mintUrl+id], mintUrl, id, updatedAt, unit',
  coco_cashu_counters: '&[mintUrl+keysetId]',
  coco_cashu_proofs:
    '&[mintUrl+secret], [mintUrl+state], [mintUrl+unit+state], [mintUrl+id+state], [mintUrl+id+unit+state], [mintUrl+unit+id+state], [unit+state], state, mintUrl, unit, id, usedByOperationId, createdByOperationId',
  coco_cashu_mint_quotes: '&[mintUrl+quote], state, mintUrl',
  coco_cashu_canonical_mint_quotes:
    '&[mintUrl+method+quoteId], &[mintUrl+quoteId], state, mintUrl, method',
  coco_cashu_melt_quotes: '&[mintUrl+method+quoteId], &[mintUrl+quoteId], state, mintUrl, method',
  coco_cashu_history:
    '++id, mintUrl, type, createdAt, [mintUrl+quoteId+type], [mintUrl+operationId]',
  coco_cashu_keypairs: '&publicKey, createdAt, derivationIndex, [purpose+derivationIndex]',
  coco_cashu_keypair_derivation_allocations: '&purpose',
  coco_cashu_send_operations: '&id, state, mintUrl, createdAt',
  coco_cashu_melt_operations: '&id, state, mintUrl, createdAt, [mintUrl+quoteId]',
  coco_cashu_receive_operations: '&id, state, mintUrl, createdAt',
  coco_cashu_auth_sessions: '&mintUrl',
  coco_cashu_mint_operations:
    '&id, state, mintUrl, createdAt, [mintUrl+quoteId], [mintUrl+method+quoteId]',
  coco_cashu_payment_request_receive_operations: '&id, state, requestId',
  coco_cashu_payment_request_receive_attempts:
    '&id, requestOperationId, requestId, state, &[requestOperationId+payloadHash], [requestId+payloadHash], &transportMessageId, &receiveOperationId',
  coco_cashu_mint_swap_operations:
    '&id, state, revision, nextAttemptAt, createdAt, &[sourceQuoteMintUrl+sourceQuoteMethod+sourceQuoteId], &[destinationQuoteMintUrl+destinationQuoteMethod+destinationQuoteId], &sourceOperationId, &destinationOperationId, [state+revision], [state+nextAttemptAt+createdAt+id]',
  coco_cashu_batch_mint_operations: '&id, state, createdAt',
  coco_cashu_batch_mint_members:
    '&[operationId+ordinal], &[operationId+mintUrl+quoteId], operationId, [mintUrl+quoteId]',
};
