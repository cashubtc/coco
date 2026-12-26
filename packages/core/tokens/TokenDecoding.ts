import { getDecodedToken, isBlsKeyset, type Token } from '@cashu/cashu-ts';
import type { Keyset } from '@core/models/Keyset.ts';
import { ProofValidationError, TokenValidationError } from '@core/models/Error.ts';
import { DEFAULT_UNIT, assertSameUnit, normalizeUnit } from '@core/amounts.ts';
import { normalizeKeysetUnit } from '@core/proofs/KeysetSelection.ts';

/** Pure decoding against an explicit metadata snapshot. */
export function decodeTokenWithKeysets(
  token: Token | string,
  keysets: Keyset[],
  expectedUnit?: string,
): Token {
  const keysetIds = keysets.map((keyset) => keyset.id);
  const decoded = typeof token === 'string' ? getDecodedToken(token, keysetIds) : token;
  const decodedForUnitResolution =
    typeof token === 'string' && isLegacyTokenWithoutUnit(token)
      ? { ...decoded, unit: undefined }
      : decoded;
  if (decoded.proofs.some((proof) => isBlsKeyset(proof.id))) {
    throw new ProofValidationError('BLS v3 keysets are not supported');
  }
  const unit = resolveTokenUnit(decodedForUnitResolution, keysets, expectedUnit);
  return { ...decoded, unit };
}

function resolveTokenUnit(token: Token, keysets: Keyset[], expectedUnit?: string): string {
  const keysetUnits = new Map(
    keysets.map((keyset) => [keyset.id, normalizeKeysetUnit(keyset.unit)]),
  );
  const resolvedProofUnits = token.proofs
    .map((proof) => keysetUnits.get(proof.id))
    .filter((unit): unit is string => unit !== undefined);
  const uniqueProofUnits = Array.from(new Set(resolvedProofUnits));

  if (uniqueProofUnits.length > 1) {
    throw new TokenValidationError(
      `Token contains proofs from multiple units: ${uniqueProofUnits.join(', ')}`,
    );
  }

  const tokenUnit =
    token.unit === undefined || token.unit === null
      ? undefined
      : normalizeUnit(token.unit, { defaultUnit: DEFAULT_UNIT });
  const resolvedUnit = tokenUnit ?? uniqueProofUnits[0] ?? DEFAULT_UNIT;

  if (tokenUnit && uniqueProofUnits[0]) {
    assertSameUnit(uniqueProofUnits[0], tokenUnit, 'Token proof keysets');
  }
  if (expectedUnit !== undefined) {
    assertSameUnit(resolvedUnit, expectedUnit, 'Token');
  }

  return resolvedUnit;
}

function stripCashuTokenPrefix(token: string): string {
  for (const prefix of ['web+cashu://', 'cashu://', 'cashu:']) {
    if (token.startsWith(prefix)) {
      return stripCashuTokenPrefix(token.slice(prefix.length));
    }
  }
  return token.startsWith('cashu') ? token.slice(5) : token;
}

function decodeBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  let buffer = 0;
  let bits = 0;
  const bytes: number[] = [];

  for (const char of normalized) {
    if (char === '=') {
      break;
    }
    const value = BASE64_ALPHABET.indexOf(char);
    if (value < 0) {
      throw new Error('Invalid base64url character');
    }
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }

  return Uint8Array.from(bytes);
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// cashu-ts defaults missing units to sat. Only a confirmed omission in a V3 token
// lets us infer the unit from its keysets instead.
function isLegacyTokenWithoutUnit(token: string): boolean {
  const payload = stripCashuTokenPrefix(token);
  if (!payload.startsWith('A')) return false;

  try {
    const json = new TextDecoder().decode(decodeBase64Url(payload.slice(1)));
    return !Object.prototype.hasOwnProperty.call(JSON.parse(json), 'unit');
  } catch {
    return false;
  }
}
