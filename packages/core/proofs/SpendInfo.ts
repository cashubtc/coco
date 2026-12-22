import {
  bytesToHex,
  getPubKeyFromPrivKey,
  hexToBytes,
  isBlsKeyset,
  type OutputDataLike,
  type Proof,
  type SpendInfo,
} from '@cashu/cashu-ts';
import { ProofValidationError } from '@core/models/Error.ts';

/** Snapshot the disclosed leaves as well as the keys. Output creators can retain their objects. */
export function copySpendInfo(info: SpendInfo): SpendInfo {
  return { ...info, ...(info.tree && { tree: [...info.tree] }) };
}

export function outputSpendInfo(output: OutputDataLike): SpendInfo | undefined {
  if (!isBlsKeyset(output.blindedMessage.id)) return;
  if (output.spendInfo) return copySpendInfo(output.spendInfo);
  // Match cashu-ts's handling of custom factories that supply only OutputData.secretKey.
  if ('secretKey' in output && output.secretKey instanceof Uint8Array) {
    return { k: bytesToHex(output.secretKey) };
  }
}

/** SpendInfo has a single level of fields. Their order is irrelevant, leaf order is significant. */
export function sameSpendInfo(left?: SpendInfo, right?: SpendInfo): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    JSON.stringify(left, Object.keys(left).sort()) ===
    JSON.stringify(right, Object.keys(right).sort())
  );
}

/**
 * Deterministic Restore and Wallet-owned v3 outputs produce bare NUT-13 bearer keys.
 * Receiver-keyed and locked disclosures can be persisted but do not establish this authority.
 * Keep verification local and synchronous inside the Wallet transaction.
 */
export function assertBearerAuthority(proof: Pick<Proof, 'id' | 'secret' | 'spend_info'>): void {
  if (!isBlsKeyset(proof.id)) return;
  const info = proof.spend_info;
  if (
    typeof info?.k !== 'string' ||
    !/^[0-9a-f]{64}$/.test(info.k) ||
    info.E !== undefined ||
    info.tree !== undefined ||
    info.u !== undefined ||
    (info.K !== undefined && info.K !== proof.secret)
  ) {
    throw new ProofValidationError('Missing or invalid v3 bearer spending information');
  }
  try {
    if (bytesToHex(getPubKeyFromPrivKey(hexToBytes(info.k))) === proof.secret) return;
  } catch {
    // A malformed scalar and a mismatched key both fail closed. Never surface private key bytes.
  }
  throw new ProofValidationError('Invalid spending key for v3 bearer proof');
}
