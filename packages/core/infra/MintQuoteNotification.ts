import { Amount, type AmountLike } from '@cashu/cashu-ts';
import { normalizeUnit } from '../amounts.ts';
import type { DefaultSupportedMintQuoteMethod } from '../api/QuoteApi.ts';
import { deriveBolt11MintQuoteState } from '../models/MintQuote.ts';
import type { MintMethodQuoteSnapshot } from '../operations/mint/MintMethodHandler.ts';

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Decode the complete quote in a NUT-17 notification, including pre-accounting BOLT11 quotes. */
export function normalizeMintQuoteNotification(
  method: DefaultSupportedMintQuoteMethod,
  payload: unknown,
): MintMethodQuoteSnapshot<DefaultSupportedMintQuoteMethod> | undefined {
  if (!payload || typeof payload !== 'object') return;
  const wire = payload as Record<string, unknown>;
  if (
    typeof wire.quote !== 'string' ||
    !wire.quote ||
    typeof wire.request !== 'string' ||
    !wire.request ||
    typeof wire.unit !== 'string' ||
    !wire.unit.trim() ||
    (wire.method !== undefined && wire.method !== method) ||
    (wire.expiry !== null && !isTimestamp(wire.expiry)) ||
    (wire.updated_at != null && !isTimestamp(wire.updated_at)) ||
    (wire.pubkey != null && typeof wire.pubkey !== 'string')
  ) {
    return;
  }

  const base = {
    quote: wire.quote,
    request: wire.request,
    unit: normalizeUnit(wire.unit),
    expiry: wire.expiry,
    updated_at: wire.updated_at ?? null,
  };
  const pubkey = wire.pubkey ?? undefined;
  const fixedAmount = method === 'bolt11' ? Amount.from(wire.amount as AmountLike) : undefined;
  if (fixedAmount?.isZero()) return;

  let paid: Amount;
  let issued: Amount;
  if (wire.amount_paid != null && wire.amount_issued != null) {
    paid = Amount.from(wire.amount_paid as AmountLike);
    issued = Amount.from(wire.amount_issued as AmountLike);
    if (issued.greaterThan(paid)) return;
  } else if (fixedAmount && wire.amount_paid === undefined && wire.amount_issued === undefined) {
    if (wire.state !== 'UNPAID' && wire.state !== 'PAID' && wire.state !== 'ISSUED') return;
    paid = wire.state === 'UNPAID' ? Amount.zero() : fixedAmount;
    issued = wire.state === 'ISSUED' ? fixedAmount : Amount.zero();
  } else {
    return;
  }

  const quote = { ...base, amount_paid: paid, amount_issued: issued };
  if (fixedAmount) {
    return {
      ...quote,
      method: 'bolt11',
      amount: fixedAmount,
      state: deriveBolt11MintQuoteState(paid, issued),
      pubkey,
    };
  }
  if (!pubkey) return;
  if (method === 'onchain') return { ...quote, method, pubkey };
  return {
    ...quote,
    method: 'bolt12',
    pubkey,
    amount: wire.amount == null ? null : Amount.from(wire.amount as AmountLike),
  };
}

/** A value snapshot independent of field order, wire representation and later callback mutations. */
export function mintQuoteNotificationSignature(
  quote: MintMethodQuoteSnapshot<DefaultSupportedMintQuoteMethod>,
): string {
  return JSON.stringify([
    quote.request,
    quote.unit,
    quote.pubkey || null,
    quote.expiry || null,
    'amount' in quote ? quote.amount : null,
    quote.amount_paid,
    quote.amount_issued,
    quote.updated_at,
  ]);
}
