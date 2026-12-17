import type { Transaction as DexieTransaction } from 'dexie';
import { planMintUrlMigration } from '@cashu/coco-core/adapter';
import type {
  AuthSessionRow,
  BatchMintMemberRow,
  BatchMintOperationRow,
  CounterRow,
  KeysetRow,
  MeltOperationRow,
  MeltQuoteRow,
  MintOperationRow,
  MintQuoteRow,
  MintRow,
  MintSwapOperationRow,
  PaymentRequestReceiveAttemptRow,
  PaymentRequestReceiveOperationRow,
  ProofRow,
  ReceiveOperationRow,
  SendOperationRow,
} from './db.ts';

interface LegacyMintQuoteRow {
  mintUrl: string;
  quote: string;
  state: 'UNPAID' | 'PAID' | 'ISSUED';
  request: string;
  amount: string | number;
  unit: string;
  expiry?: number | null;
  pubkey?: string | null;
}

interface IdbHistoryRow {
  id: number;
  mintUrl: string;
  type: 'mint' | 'melt' | 'send' | 'receive';
  unit: string;
  amount: string | number;
  createdAt: number;
  quoteId?: string | null;
  state?: string | null;
  paymentRequest?: string | null;
  tokenJson?: string | null;
  metadata?: Record<string, string> | string | null;
  operationId?: string | null;
}

/**
 * Dexie v37 upgrade:
 * Loads a snapshot of all mint-URL-bearing stores, delegates planning and conflict detection
 * to core's `planMintUrlMigration()`, and applies the resulting plan atomically inside the
 * IndexedDB versionchange transaction.
 */
export async function canonicalizePersistedMintUrls(tx: DexieTransaction): Promise<void> {
  const [
    mintRows,
    keysetRows,
    counterRows,
    authRows,
    proofRows,
    legacyMintQuoteRows,
    canonicalMintQuoteRows,
    meltQuoteRows,
    historyRows,
    sendOpRows,
    meltOpRows,
    receiveOpRows,
    mintOpRows,
    batchOpRows,
    batchMemberRows,
    swapRows,
    prOpRows,
    prAttemptRows,
  ] = (await Promise.all([
    tx.table('coco_cashu_mints').toArray(),
    tx.table('coco_cashu_keysets').toArray(),
    tx.table('coco_cashu_counters').toArray(),
    tx.table('coco_cashu_auth_sessions').toArray(),
    tx.table('coco_cashu_proofs').toArray(),
    tx.table('coco_cashu_mint_quotes').toArray(),
    tx.table('coco_cashu_canonical_mint_quotes').toArray(),
    tx.table('coco_cashu_melt_quotes').toArray(),
    tx.table('coco_cashu_history').toArray(),
    tx.table('coco_cashu_send_operations').toArray(),
    tx.table('coco_cashu_melt_operations').toArray(),
    tx.table('coco_cashu_receive_operations').toArray(),
    tx.table('coco_cashu_mint_operations').toArray(),
    tx.table('coco_cashu_batch_mint_operations').toArray(),
    tx.table('coco_cashu_batch_mint_members').toArray(),
    tx.table('coco_cashu_mint_swap_operations').toArray(),
    tx.table('coco_cashu_payment_request_receive_operations').toArray(),
    tx.table('coco_cashu_payment_request_receive_attempts').toArray(),
  ])) as [
    MintRow[],
    KeysetRow[],
    CounterRow[],
    AuthSessionRow[],
    ProofRow[],
    LegacyMintQuoteRow[],
    MintQuoteRow[],
    MeltQuoteRow[],
    IdbHistoryRow[],
    SendOperationRow[],
    MeltOperationRow[],
    ReceiveOperationRow[],
    MintOperationRow[],
    BatchMintOperationRow[],
    BatchMintMemberRow[],
    MintSwapOperationRow[],
    PaymentRequestReceiveOperationRow[],
    PaymentRequestReceiveAttemptRow[],
  ];

  const plan = planMintUrlMigration({
    mints: mintRows.map((row) => ({
      mintUrl: row.mintUrl,
      name: row.name,
      mintInfo: row.mintInfo,
      trusted: row.trusted !== false,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    keysets: keysetRows.map((row) => ({
      mintUrl: row.mintUrl,
      id: row.id,
      unit: row.unit ?? null,
      keypairs: row.keypairs,
      active: row.active,
      feePpk: row.feePpk,
      finalExpiry: row.finalExpiry ?? null,
      updatedAt: row.updatedAt,
    })),
    counters: counterRows,
    authSessions: authRows,
    proofs: proofRows.map((row) => ({
      mintUrl: row.mintUrl,
      id: row.id,
      unit: row.unit ?? null,
      amount: row.amount,
      secret: row.secret,
      C: row.C,
      dleqJson: row.dleqJson ?? null,
      witnessJson: row.witness ?? null,
      state: row.state,
      createdAt: row.createdAt,
      usedByOperationId: row.usedByOperationId ?? null,
      createdByOperationId: row.createdByOperationId ?? null,
    })),
    legacyMintQuotes: legacyMintQuoteRows.map((row) => ({
      mintUrl: row.mintUrl,
      quote: row.quote,
      state: row.state,
      request: row.request,
      amount: row.amount,
      unit: row.unit,
      expiry: row.expiry ?? null,
      pubkey: row.pubkey ?? null,
    })),
    canonicalMintQuotes: canonicalMintQuoteRows.map((row) => ({
      mintUrl: row.mintUrl,
      method: row.method,
      quoteId: row.quoteId,
      state: row.state,
      request: row.request,
      amount: row.amount,
      unit: row.unit,
      expiry: row.expiry,
      pubkey: row.pubkey ?? null,
      quoteDataJson: row.quoteDataJson ?? '{}',
      amountPaid: row.amountPaid,
      amountIssued: row.amountIssued,
      remoteUpdatedAt: row.remoteUpdatedAt ?? null,
      lastObservedRemoteState: row.lastObservedRemoteState ?? null,
      lastObservedRemoteStateAt: row.lastObservedRemoteStateAt ?? null,
      reusable: row.reusable,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    meltQuotes: meltQuoteRows.map((row) => ({
      mintUrl: row.mintUrl,
      method: row.method,
      quoteId: row.quoteId,
      state: row.state,
      request: row.request,
      amount: row.amount,
      unit: row.unit,
      expiry: row.expiry,
      fee_reserve: row.fee_reserve ?? null,
      payment_preimage: row.payment_preimage ?? null,
      fee_options_json: row.fee_options != null ? JSON.stringify(row.fee_options) : null,
      outpoint: row.outpoint ?? null,
      changeJson: row.change != null ? JSON.stringify(row.change) : null,
      lastObservedRemoteState: row.lastObservedRemoteState ?? null,
      lastObservedRemoteStateAt: row.lastObservedRemoteStateAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    history: historyRows.map((row) => ({
      id: row.id,
      mintUrl: row.mintUrl,
      type: row.type,
      unit: row.unit,
      amount: row.amount,
      createdAt: row.createdAt,
      quoteId: row.quoteId ?? null,
      state: row.state ?? null,
      paymentRequest: row.paymentRequest ?? null,
      tokenJson: row.tokenJson ?? null,
      metadata:
        typeof row.metadata === 'string'
          ? row.metadata
          : row.metadata != null
            ? JSON.stringify(row.metadata)
            : null,
      operationId: row.operationId ?? null,
    })),
    sendOperations: sendOpRows.map((row) => ({
      id: row.id,
      mintUrl: row.mintUrl,
      tokenJson: row.tokenJson ?? null,
    })),
    meltOperations: meltOpRows.map((row) => ({
      id: row.id,
      mintUrl: row.mintUrl,
      quoteId: row.quoteId ?? null,
    })),
    receiveOperations: receiveOpRows.map((row) => ({ id: row.id, mintUrl: row.mintUrl })),
    mintOperations: mintOpRows.map((row) => ({ id: row.id, mintUrl: row.mintUrl })),
    batchMintOperations: batchOpRows.map((row) => ({ id: row.id, mintUrl: row.mintUrl })),
    batchMintMembers: batchMemberRows.map((row) => ({
      operationId: row.operationId,
      ordinal: row.ordinal,
      mintUrl: row.mintUrl,
      quoteId: row.quoteId,
    })),
    mintSwapOperations: swapRows.map((row) => ({
      id: row.id,
      sourceQuoteMintUrl: row.sourceQuoteMintUrl,
      sourceQuoteMethod: row.sourceQuoteMethod,
      sourceQuoteId: row.sourceQuoteId,
      destinationQuoteMintUrl: row.destinationQuoteMintUrl,
      destinationQuoteMethod: row.destinationQuoteMethod,
      destinationQuoteId: row.destinationQuoteId,
      recordJson: row.recordJson,
    })),
    paymentRequestReceiveOperations: prOpRows.map((row) => ({
      id: row.id,
      mintsJson: row.mintsJson,
    })),
    paymentRequestReceiveAttempts: prAttemptRows.map((row) => ({
      id: row.id,
      mintUrl: row.mintUrl,
    })),
  });

  for (const { sources, merged } of plan.mints) {
    for (const source of sources) {
      await tx.table('coco_cashu_mints').delete(source.mintUrl);
    }
    await tx.table('coco_cashu_mints').put({
      mintUrl: merged.mintUrl,
      name: merged.name,
      mintInfo: merged.mintInfo,
      trusted: merged.trusted,
      createdAt: merged.createdAt,
      updatedAt: merged.updatedAt,
    } satisfies MintRow);
  }

  for (const { sources, merged } of plan.keysets) {
    for (const source of sources) {
      await tx.table('coco_cashu_keysets').delete([source.mintUrl, source.id]);
    }
    await tx.table('coco_cashu_keysets').put({
      mintUrl: merged.mintUrl,
      id: merged.id,
      keypairs: merged.keypairs,
      active: merged.active,
      feePpk: merged.feePpk,
      updatedAt: merged.updatedAt,
      ...(merged.unit != null ? { unit: merged.unit } : {}),
      ...(merged.finalExpiry != null ? { finalExpiry: merged.finalExpiry } : {}),
    } satisfies KeysetRow);
  }

  for (const { sources, merged } of plan.counters) {
    for (const source of sources) {
      await tx.table('coco_cashu_counters').delete([source.mintUrl, source.keysetId]);
    }
    await tx.table('coco_cashu_counters').put(merged satisfies CounterRow);
  }

  for (const { sources, merged } of plan.authSessions) {
    for (const source of sources) {
      await tx.table('coco_cashu_auth_sessions').delete(source.mintUrl);
    }
    await tx.table('coco_cashu_auth_sessions').put(merged satisfies AuthSessionRow);
  }

  for (const { sources, merged } of plan.proofs) {
    for (const source of sources) {
      await tx.table('coco_cashu_proofs').delete([source.mintUrl, source.secret]);
    }
    await tx.table('coco_cashu_proofs').put({
      mintUrl: merged.mintUrl,
      id: merged.id,
      unit: merged.unit,
      amount: merged.amount,
      secret: merged.secret,
      C: merged.C,
      dleqJson: merged.dleqJson,
      witness: merged.witnessJson,
      state: merged.state,
      createdAt: merged.createdAt,
      usedByOperationId: merged.usedByOperationId,
      createdByOperationId: merged.createdByOperationId,
    } satisfies ProofRow);
  }

  for (const { sources, merged } of plan.legacyMintQuotes) {
    for (const source of sources) {
      await tx.table('coco_cashu_mint_quotes').delete([source.mintUrl, source.quote]);
    }
    await tx.table('coco_cashu_mint_quotes').put(merged);
  }

  for (const { sources, merged } of plan.canonicalMintQuotes) {
    for (const source of sources) {
      await tx
        .table('coco_cashu_canonical_mint_quotes')
        .delete([source.mintUrl, source.method, source.quoteId]);
    }
    await tx.table('coco_cashu_canonical_mint_quotes').put({
      ...merged,
      lastObservedRemoteState: merged.lastObservedRemoteState as
        | 'UNPAID'
        | 'PAID'
        | 'ISSUED'
        | null,
    } satisfies MintQuoteRow);
  }

  for (const { sources, merged } of plan.meltQuotes) {
    for (const source of sources) {
      await tx
        .table('coco_cashu_melt_quotes')
        .delete([source.mintUrl, source.method, source.quoteId]);
    }
    await tx.table('coco_cashu_melt_quotes').put({
      mintUrl: merged.mintUrl,
      method: merged.method,
      quoteId: merged.quoteId,
      quote: merged.quoteId,
      state: merged.state,
      request: merged.request,
      amount: merged.amount,
      unit: merged.unit,
      expiry: merged.expiry,
      fee_reserve: merged.fee_reserve,
      payment_preimage: merged.payment_preimage,
      outpoint: merged.outpoint,
      lastObservedRemoteState: merged.lastObservedRemoteState as
        | 'UNPAID'
        | 'PENDING'
        | 'PAID'
        | null,
      lastObservedRemoteStateAt: merged.lastObservedRemoteStateAt,
      createdAt: merged.createdAt,
      updatedAt: merged.updatedAt,
      ...(merged.fee_options_json != null
        ? { fee_options: JSON.parse(merged.fee_options_json) }
        : {}),
      ...(merged.changeJson != null ? { change: JSON.parse(merged.changeJson) } : {}),
    } satisfies MeltQuoteRow);
  }

  for (const id of plan.historyDeletes) {
    await tx.table('coco_cashu_history').delete(id);
  }
  for (const update of plan.historyUpdates) {
    await tx.table('coco_cashu_history').update(update.id, {
      mintUrl: update.mintUrl,
      tokenJson: update.tokenJson,
    });
  }

  for (const update of plan.sendOperations) {
    await tx.table('coco_cashu_send_operations').update(update.id, {
      mintUrl: update.mintUrl,
      tokenJson: update.tokenJson,
    });
  }

  const simpleUpdates: ReadonlyArray<
    readonly [string, readonly { id: string; mintUrl: string }[]]
  > = [
    ['coco_cashu_melt_operations', plan.meltOperations],
    ['coco_cashu_receive_operations', plan.receiveOperations],
    ['coco_cashu_mint_operations', plan.mintOperations],
    ['coco_cashu_batch_mint_operations', plan.batchMintOperations],
    ['coco_cashu_payment_request_receive_attempts', plan.paymentRequestReceiveAttempts],
  ];
  for (const [table, updates] of simpleUpdates) {
    for (const update of updates) {
      await tx.table(table).update(update.id, { mintUrl: update.mintUrl });
    }
  }

  for (const update of plan.batchMintMembers) {
    await tx
      .table('coco_cashu_batch_mint_members')
      .update([update.operationId, update.ordinal], { mintUrl: update.mintUrl });
  }

  for (const update of plan.mintSwapOperations) {
    await tx.table('coco_cashu_mint_swap_operations').update(update.id, {
      sourceQuoteMintUrl: update.sourceQuoteMintUrl,
      destinationQuoteMintUrl: update.destinationQuoteMintUrl,
      recordJson: update.recordJson,
    });
  }

  for (const update of plan.paymentRequestReceiveOperations) {
    await tx
      .table('coco_cashu_payment_request_receive_operations')
      .update(update.id, { mintsJson: update.mintsJson });
  }
}
