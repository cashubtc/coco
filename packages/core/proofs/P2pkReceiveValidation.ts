import {
  JSONInt,
  getP2PKExpectedWitnessPubkeys,
  parseP2PKSecret,
  type Secret,
} from '@cashu/cashu-ts';
import { ProofValidationError } from '../models/Error.ts';

/**
 * Resolve supported, independent single-signature paths at preparation time.
 * An empty list means no witness is needed. The mint remains authoritative about time.
 */
export function getReceiveSigningKeys(secret: string, nowSeconds: number): string[] {
  let script: unknown;
  try {
    script = JSON.parse(secret);
  } catch {
    return [];
  }
  if (!Array.isArray(script) || script[0] !== 'P2PK') {
    throw new ProofValidationError('Only P2PK locking scripts are supported');
  }

  // The secret is itself JSON, even in an object token. Reject duplicate fields before
  // parsing its conditions so the mint and Wallet cannot select different locks.
  try {
    JSONInt.parse(secret, undefined, { strict: true });
  } catch {
    throw new ProofValidationError('Invalid P2PK spending condition');
  }
  let parsed: Secret;
  try {
    parsed = parseP2PKSecret(secret);
    // This also validates keys in both paths (encoding, curve membership and duplicates).
    // Ignore its clock-dependent selection: cashu-ts 5.0.0-rc.4 expires at equality.
    getP2PKExpectedWitnessPubkeys(parsed);
  } catch (error) {
    throw new ProofValidationError(
      error instanceof Error ? error.message : 'Invalid P2PK spending condition',
    );
  }
  const tags = parsed[1].tags;
  if (tags !== undefined && !Array.isArray(tags)) {
    throw new ProofValidationError('Invalid P2PK tags');
  }
  const flag = readTag(parsed, 'sigflag');
  if (flag && (flag.length !== 1 || flag[0] !== 'SIG_INPUTS')) {
    throw new ProofValidationError('Only SIG_INPUTS P2PK receive is supported; SIG_ALL is not');
  }

  const additionalKeys = readKeys(parsed, 'pubkeys');
  const mainKeys = [parsed[1].data.toLowerCase(), ...(additionalKeys ?? [])];
  const refundKeys = readKeys(parsed, 'refund');
  const requiredSignatures = readThreshold(parsed, 'n_sigs', mainKeys.length);
  const requiredRefundSignatures = readThreshold(parsed, 'n_sigs_refund', refundKeys?.length ?? 0);

  // Invalid/missing locktime means permanent, never unlocked. Avoid parseInt's partial parsing
  // and cashu-ts 5.0.0-rc.4's >= expiry check: NUT-11 keeps the lock active at equality.
  const locktimeValues = readTag(parsed, 'locktime');
  const locktime = locktimeValues?.length === 1 ? parseInteger(locktimeValues[0]!) : undefined;
  const expired = locktime !== undefined && nowSeconds > locktime;
  if (expired && refundKeys === undefined) return [];

  // Expiry adds a refund path; it never revokes the original authorization. Each candidate
  // satisfies a complete path by itself, so signatures from different paths are never combined.
  const originalCandidates = requiredSignatures === 1 ? mainKeys : [];
  const refundCandidates =
    expired && refundKeys && requiredRefundSignatures === 1 ? refundKeys : [];
  const signingKeys = originalCandidates.concat(refundCandidates);
  if (!signingKeys.length) throw new ProofValidationError('Multisig is not supported');
  return [...new Set(signingKeys)];
}

function readKeys(secret: Secret, tag: 'pubkeys' | 'refund'): string[] | undefined {
  const keys = readTag(secret, tag);
  if (keys === undefined) return undefined;
  if (keys.length === 0) throw new ProofValidationError(`Empty P2PK ${tag} tag`);
  return keys.map((key) => key.toLowerCase());
}

// cashu-ts getTag treats a tag without values as absent. In particular, an empty refund tag
// must not make a proof spendable by anyone just because its locktime has expired.
function readTag(secret: Secret, tag: string): string[] | undefined {
  return secret[1].tags?.find((entry) => entry[0] === tag)?.slice(1);
}

function parseInteger(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function readThreshold(secret: Secret, tag: string, keyCount: number): number {
  const values = readTag(secret, tag);
  if (values === undefined) return 1;
  const value = values.length === 1 ? parseInteger(values[0]!) : undefined;
  if (value === undefined || value < 1 || value > keyCount) {
    throw new ProofValidationError(`Invalid P2PK ${tag} threshold`);
  }
  return value;
}
