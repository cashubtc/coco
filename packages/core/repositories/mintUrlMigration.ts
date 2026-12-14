import { PaymentRequest } from '@cashu/cashu-ts';
import {
  deserializeMintSwapOperation,
  serializeMintSwapOperation,
} from '../operations/mintSwap/MintSwapSerialization.ts';
import { hashPaymentRequestPayload } from '../operations/paymentRequestReceive/hashPaymentRequestPayload.ts';
import type { ParsedPaymentRequestPayload } from '../operations/paymentRequestReceive/PaymentRequestReceiveOperation.ts';
import { normalizeMintUrl, normalizeMintUrls, normalizeProofMintUrls } from '../utils.ts';

interface StoredMintUrlFields {
  mintUrl?: string;
  tokenJson?: string | null;
  inputProofsJson?: string | null;
  mintsJson?: string;
  encodedRequest?: string;
  payloadJson?: string | null;
  payloadHash?: string;
  sourceQuoteMintUrl?: string;
  destinationQuoteMintUrl?: string;
  recordJson?: string;
}

type MintUrlChanges = Partial<Record<keyof StoredMintUrlFields, string>>;

/**
 * Return just the fields changed by canonicalizing a stored Wallet row. Apply these
 * together in the adapter's upgrade transaction, rejecting any unique key collision.
 * Supply both payloadJson and payloadHash for attempts, mintsJson and encodedRequest
 * for incoming requests, and both quote URL projections with a Mint Swap recordJson.
 */
export function getMintUrlMigrationChanges(row: StoredMintUrlFields): MintUrlChanges {
  const changes: MintUrlChanges = {};
  if (row.mintUrl !== undefined) {
    const mintUrl = normalizeMintUrl(row.mintUrl);
    if (mintUrl !== row.mintUrl) changes.mintUrl = mintUrl;
  }

  if (row.tokenJson) {
    const token = JSON.parse(row.tokenJson) as { mint: string; proofs?: { mintUrl?: string }[] };
    const mint = normalizeMintUrl(token.mint);
    const proofs = token.proofs && normalizeProofMintUrls(token.proofs);
    if (mint !== token.mint || proofs !== token.proofs) {
      changes.tokenJson = JSON.stringify({ ...token, mint, proofs });
    }
  }

  if (row.inputProofsJson) {
    // Older Receive operations retained local metadata when given a token object.
    const proofs = JSON.parse(row.inputProofsJson) as object[];
    const normalized = normalizeProofMintUrls(proofs);
    if (normalized !== proofs) changes.inputProofsJson = JSON.stringify(normalized);
  }

  if (row.mintsJson) {
    const stored = JSON.parse(row.mintsJson) as string[];
    const mints = normalizeMintUrls(stored);
    if (mints !== stored) changes.mintsJson = JSON.stringify(mints);
  }

  // Coco issues creqA and creqB. Keep the original format and leave opaque encodings alone.
  if (row.encodedRequest && /^(creqA|CREQB|creqb)/.test(row.encodedRequest)) {
    const request = PaymentRequest.fromEncodedRequest(row.encodedRequest);
    const mints = request.mints && normalizeMintUrls(request.mints);
    if (mints !== request.mints) {
      request.mints = mints;
      changes.encodedRequest = row.encodedRequest.startsWith('creqA')
        ? request.toEncodedCreqA()
        : request.toEncodedCreqB();
    }
  }

  if (row.payloadJson) {
    const payload = JSON.parse(row.payloadJson) as ParsedPaymentRequestPayload;
    const mint = normalizeMintUrl(payload.mint);
    const proofs = normalizeProofMintUrls(payload.proofs);
    if (mint !== payload.mint || proofs !== payload.proofs) {
      // Verify the original hash before binding recovery to the canonical URL.
      if (hashPaymentRequestPayload(payload) !== row.payloadHash) {
        throw new Error('Stored payment request payload hash mismatch');
      }
      const normalized = { ...payload, mint, proofs };
      changes.payloadJson = JSON.stringify(normalized);
      changes.payloadHash = hashPaymentRequestPayload(normalized);
    }
  }

  if (row.recordJson) {
    // The Mint Swap parser normalizes both legs and checks the embedded quote identities.
    const swap = deserializeMintSwapOperation(row.recordJson);
    if (
      !row.sourceQuoteMintUrl ||
      !row.destinationQuoteMintUrl ||
      normalizeMintUrl(row.sourceQuoteMintUrl) !== swap.sourceQuote.mintUrl ||
      normalizeMintUrl(row.destinationQuoteMintUrl) !== swap.destinationQuote.mintUrl
    ) {
      throw new Error('Stored Mint Swap projections do not match the operation record');
    }
    const recordJson = serializeMintSwapOperation(swap);
    if (recordJson !== row.recordJson) changes.recordJson = recordJson;
    if (swap.sourceQuote.mintUrl !== row.sourceQuoteMintUrl)
      changes.sourceQuoteMintUrl = swap.sourceQuote.mintUrl;
    if (swap.destinationQuote.mintUrl !== row.destinationQuoteMintUrl)
      changes.destinationQuoteMintUrl = swap.destinationQuote.mintUrl;
  }
  return changes;
}
