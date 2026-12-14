import { Amount } from '@cashu/cashu-ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { computeYHexForSecrets, normalizeProofMintUrls, parseMintUrl } from '../../utils.ts';
import type { ParsedPaymentRequestPayload } from './PaymentRequestReceiveOperation.ts';

export interface PaymentRequestDelivery {
  payload: ParsedPaymentRequestPayload;
  /** Only the first hash is used for new records. */
  hashes: [string, ...string[]];
}

export function identifyPaymentRequestDelivery(
  input: ParsedPaymentRequestPayload,
): PaymentRequestDelivery {
  const { canonical: mint, trailingSlashes } = parseMintUrl(input.mint);
  const proofs = normalizeProofMintUrls(input.proofs);
  const payload = { ...input, mint, proofs };
  const hashes: PaymentRequestDelivery['hashes'] = [hashPaymentRequestPayload(payload)];

  // Terminal attempts discard their proofs, so an upgrade cannot rehash them.
  // On redelivery, check exactly the two historical paths: claim stripped one
  // slash, and ingest stripped a second one when forwarding to claim.
  for (const removed of [1, 2]) {
    const remaining = Math.max(0, trailingSlashes - removed);
    if (remaining > 0 || proofs !== input.proofs) {
      hashes.push(hashPaymentRequestPayload({ ...input, mint: mint + '/'.repeat(remaining) }));
    }
    if (remaining === 0) break;
  }
  return { payload, hashes };
}

export function hashPaymentRequestPayload(payload: ParsedPaymentRequestPayload): string {
  const proofYHexes = computeYHexForSecrets(payload.proofs.map((proof) => proof.secret));
  const proofSummaries = payload.proofs
    .map((proof, index) => {
      const {
        id,
        amount,
        C,
        secret: _secret,
        ...proofMetadata
      } = proof as typeof proof & Record<string, unknown>;
      return {
        y: proofYHexes[index] ?? '',
        id,
        amount: Amount.from(amount).toString(),
        C,
        metadata: canonicalizePayloadHashValue(proofMetadata),
      };
    })
    .sort((a, b) => a.y.localeCompare(b.y));
  const canonical = JSON.stringify({
    id: payload.id,
    memo: payload.memo,
    mint: payload.mint,
    unit: payload.unit,
    proofs: proofSummaries,
  });
  return bytesToHex(sha256(new TextEncoder().encode(canonical)));
}

function canonicalizePayloadHashValue(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizePayloadHashValue(item));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entryValue]) => entryValue !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entryValue]) => [key, canonicalizePayloadHashValue(entryValue)]),
    );
  }
  return value;
}
