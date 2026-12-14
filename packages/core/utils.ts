import {
  Amount,
  hashToCurve,
  OutputData,
  PaymentRequest,
  type AmountLike,
  type OutputDataLike,
  type Proof,
  type SerializedBlindedSignature,
  type Token,
} from '@cashu/cashu-ts';
import type { CoreProof, ProofState } from './types';
import type { Logger } from './logging/Logger.ts';
import { TokenValidationError } from './models/Error.ts';
import { normalizeUnit } from './amounts.ts';

// ============================================================================
// OutputData Serialization Types
// ============================================================================

/**
 * Stored form of a BlindedMessage (JSON-safe)
 */
export interface StoredBlindedMessage {
  amount: string | number;
  id: string;
  B_: string;
}

/**
 * Serialized form of a single OutputData entry (JSON-safe)
 */
export interface SerializedOutput {
  blindedMessage: StoredBlindedMessage;
  blindingFactor: string; // hex-encoded bigint
  secret: string; // hex-encoded Uint8Array
  ephemeralE?: string;
}

/**
 * Serialized form of OutputData for keep and send (JSON-safe)
 */
export interface SerializedOutputData {
  keep: SerializedOutput[];
  send: SerializedOutput[];
}

export interface ProofStateInput {
  id: string;
  secret: string;
}

/**
 * JSON-safe form of a blinded signature for repository persistence.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export type StoredBlindedSignature = Omit<SerializedBlindedSignature, 'amount'> & {
  amount: string;
};

// ============================================================================
// OutputData Serialization Functions
// ============================================================================

/**
 * Convert a Uint8Array to hex string
 */
function uint8ArrayToHex(arr: Uint8Array): string {
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Convert a hex string to Uint8Array
 */
function hexToUint8Array(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

/**
 * Serialize a single OutputData to JSON-safe format
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function serializeOutput(output: OutputDataLike): SerializedOutput {
  return {
    blindedMessage: {
      amount: serializeAmount(output.blindedMessage.amount),
      id: output.blindedMessage.id,
      B_: output.blindedMessage.B_,
    },
    blindingFactor: output.blindingFactor.toString(16),
    secret: uint8ArrayToHex(output.secret),
    ...(output.ephemeralE === undefined ? {} : { ephemeralE: output.ephemeralE }),
  };
}

/**
 * Deserialize a single SerializedOutput back to OutputData
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function deserializeOutput(serialized: SerializedOutput): OutputData {
  return new OutputData(
    {
      amount: deserializeAmount(serialized.blindedMessage.amount),
      id: serialized.blindedMessage.id,
      B_: serialized.blindedMessage.B_,
    },
    BigInt('0x' + serialized.blindingFactor),
    hexToUint8Array(serialized.secret),
    serialized.ephemeralE,
  );
}

/**
 * Serialize OutputData arrays for keep and send to JSON-safe format
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function serializeOutputData(data: {
  keep: OutputDataLike[];
  send: OutputDataLike[];
}): SerializedOutputData {
  return {
    keep: data.keep.map(serializeOutput),
    send: data.send.map(serializeOutput),
  };
}

/**
 * Deserialize SerializedOutputData back to OutputData arrays
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function deserializeOutputData(serialized: SerializedOutputData): {
  keep: OutputData[];
  send: OutputData[];
} {
  return {
    keep: serialized.keep.map(deserializeOutput),
    send: serialized.send.map(deserializeOutput),
  };
}

/**
 * Decode a hex-encoded secret to its string representation (matching proof.secret)
 */
function decodeSecretHex(hexSecret: string): string {
  const bytes = hexToUint8Array(hexSecret);
  return new TextDecoder().decode(bytes);
}

/**
 * Extract secrets from serialized output data.
 * Returns the string form of secrets (matching proof.secret in Proof objects).
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function getSecretsFromSerializedOutputData(serialized: SerializedOutputData): {
  keepSecrets: string[];
  sendSecrets: string[];
} {
  return {
    keepSecrets: serialized.keep.map((o) => decodeSecretHex(o.secret)),
    sendSecrets: serialized.send.map((o) => decodeSecretHex(o.secret)),
  };
}

export function getProofStateInputsFromSerializedOutputs(
  outputs: SerializedOutput[],
): ProofStateInput[] {
  return outputs.map((output) => ({
    id: output.blindedMessage.id,
    secret: decodeSecretHex(output.secret),
  }));
}

export function mapProofToCoreProof(
  mintUrl: string,
  state: ProofState,
  proofs: Proof[],
  options: { unit: string; createdByOperationId?: string },
): CoreProof[] {
  const unit = normalizeUnit(options.unit);
  return proofs.map((p) => ({
    ...p,
    mintUrl,
    unit,
    state,
    createdByOperationId: options?.createdByOperationId,
  }));
}

export function toAmount(value: AmountLike): Amount {
  return Amount.from(value);
}

export function sumAmounts(values: Iterable<AmountLike>): Amount {
  return Amount.sum(values);
}

/**
 * Serialize an Amount as a decimal string for repository persistence.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function serializeAmount(value: AmountLike): string {
  return Amount.from(value).toString();
}

/**
 * Serialize repository data to JSON, representing bigint values as decimal strings.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function stringifyJson(value: unknown): string {
  const json = JSON.stringify(value, (_key, value) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
  if (json === undefined) {
    throw new TypeError('Value cannot be serialized to JSON');
  }
  return json;
}

/**
 * Hydrate an Amount from a repository representation.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function deserializeAmount(value: string | number | bigint | Amount): Amount {
  return Amount.from(value);
}

function deserializeStoredAmount(value: unknown): Amount {
  if (
    value instanceof Amount ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
  ) {
    return deserializeAmount(value);
  }

  // IndexedDB structured cloning removed the Amount prototype from legacy rows while retaining
  // its private TypeScript field as an own property.
  if (value && typeof value === 'object' && 'value' in value) {
    const legacyValue = (value as { value: unknown }).value;
    if (
      typeof legacyValue === 'string' ||
      typeof legacyValue === 'number' ||
      typeof legacyValue === 'bigint'
    ) {
      return deserializeAmount(legacyValue);
    }
  }

  throw new TypeError('Stored amount is invalid');
}

/**
 * Convert blinded signatures to a repository-safe form.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function serializeBlindedSignatures(
  signatures: SerializedBlindedSignature[] | undefined,
): StoredBlindedSignature[] | undefined {
  return signatures?.map((signature) => ({
    ...signature,
    amount: serializeAmount(signature.amount),
  }));
}

/**
 * Restore blinded signature Amount instances after repository hydration.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function deserializeBlindedSignatures(
  value: unknown,
): SerializedBlindedSignature[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new TypeError('Stored blinded signatures must be an array');
  }

  return value.map((signature, index) => {
    if (!signature || typeof signature !== 'object' || !('amount' in signature)) {
      throw new TypeError(`Stored blinded signature ${index} is invalid`);
    }
    return {
      ...(signature as Omit<SerializedBlindedSignature, 'amount'>),
      amount: deserializeStoredAmount((signature as { amount: unknown }).amount),
    };
  });
}

/**
 * Hydrate token proof amounts from a repository representation.
 *
 * @remarks
 * Unstable repository contract starting with v3: minor or major releases may introduce
 * breaking changes with adapter migration notes. Patch releases preserve compatibility.
 *
 * @see {@link https://github.com/cashubtc/coco/blob/master/packages/core/README.md#repository-compatibility | Repository compatibility policy}
 */
export function deserializeToken(value: unknown): Token | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const token = value as Token;
  return {
    ...token,
    proofs: Array.isArray(token.proofs)
      ? token.proofs.map((proof) => ({
          ...proof,
          amount: deserializeAmount(proof.amount),
        }))
      : [],
  };
}

export function assertNonNegativeInteger(paramName: string, value: number, logger?: Logger): void {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    logger?.warn('Invalid numeric value', { [paramName]: value });
    throw new Error(`${paramName} must be a non-negative integer`);
  }
}

export function assertNonNegativeAmountLike(
  paramName: string,
  value: AmountLike,
  logger?: Logger,
): Amount {
  try {
    return Amount.from(value);
  } catch (error) {
    logger?.warn('Invalid amount value', { [paramName]: value, error });
    throw new Error(`${paramName} must be a non-negative integer amount`, { cause: error });
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  let base64: string | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Buf = (globalThis as any).Buffer;
  if (typeof Buf !== 'undefined') {
    base64 = Buf.from(bytes).toString('base64');
  } else if (typeof btoa !== 'undefined') {
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    base64 = btoa(bin);
  }
  if (!base64) {
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateSubId(): string {
  const length = 16;
  const bytes = new Uint8Array(length);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cryptoObj: any = (globalThis as any).crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return toBase64Url(bytes);
}

/**
 * Compute the Y point (hex, compressed) for a single secret using hash-to-curve.
 */
export function computeYHexForSecrets(secrets: string[]): string[] {
  const encoder = new TextEncoder();
  return secrets.map((secret) => hashToCurve(encoder.encode(secret)).toHex(true));
}

/**
 * Build bidirectional maps between secrets and their Y points (hex) using hash-to-curve.
 * - yHexBySecret: secret -> Y hex
 * - secretByYHex: Y hex -> secret
 */
export function buildYHexMapsForSecrets(secrets: string[]): {
  yHexBySecret: Map<string, string>;
  secretByYHex: Map<string, string>;
} {
  const yHexBySecret = new Map<string, string>();
  const secretByYHex = new Map<string, string>();
  const yHexes = computeYHexForSecrets(secrets);
  for (let i = 0; i < secrets.length; i++) {
    const secret = secrets[i];
    const yHex = yHexes[i];
    if (!secret || !yHex) continue;
    yHexBySecret.set(secret, yHex);
    secretByYHex.set(yHex, secret);
  }
  return { yHexBySecret, secretByYHex };
}

/**
 * Normalize a mint URL to prevent duplicates from variations like:
 * - Trailing slashes: https://mint.com/a//b/// -> https://mint.com/a//b
 * - Case differences in hostname: https://MINT.com -> https://mint.com
 * - Default ports: https://mint.com:443 -> https://mint.com
 * - Redundant path segments: https://mint.com/./path -> https://mint.com/path
 */
export function normalizeMintUrl(mintUrl: string): string {
  return parseMintUrl(mintUrl).canonical;
}

/** Keep the original list when every mint is already canonical. */
export function normalizeMintUrls(mints: string[]): string[] {
  const normalized = mints.map(normalizeMintUrl);
  return normalized.some((mint, index) => mint !== mints[index]) ? normalized : mints;
}

export function normalizePaymentRequestMints(request: PaymentRequest): PaymentRequest {
  if (!request.mints) return request;
  const mints = normalizeMintUrls(request.mints);
  return mints === request.mints ? request : new PaymentRequest({ ...request, mints });
}

/** Retain the trailing slash count for matching legacy payment request hashes. */
export function parseMintUrl(mintUrl: string) {
  const url = new URL(mintUrl);

  // URL normalizes the host, default port and dot segments. Interior slashes are significant.
  const path = url.pathname;
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  return {
    canonical: `${url.protocol}//${url.host}${path.slice(0, end)}`,
    trailingSlashes: path.length - end,
  };
}

/**
 * Exact Sends can carry local CoreProof metadata into tokens and incoming payloads.
 * Preserve all proof material and return the original array when no URL changed.
 */
export function normalizeProofMintUrls<T extends object>(proofs: T[]): T[] {
  let normalized = proofs;
  for (const [index, proof] of proofs.entries()) {
    if (!('mintUrl' in proof) || typeof proof.mintUrl !== 'string') continue;
    // Unrecognized extensions on incoming proofs are opaque to Coco.
    let mintUrl: string;
    try {
      mintUrl = normalizeMintUrl(proof.mintUrl);
    } catch {
      continue;
    }
    if (mintUrl === proof.mintUrl) continue;
    if (normalized === proofs) normalized = proofs.slice();
    normalized[index] = { ...proof, mintUrl };
  }
  return normalized;
}

export function isValidToken(token: Token): void {
  if (!token) {
    throw new TokenValidationError('Token is required');
  }
  if (!token.mint) {
    throw new TokenValidationError('Token mint URL is required');
  }
  if (!token.proofs) {
    throw new TokenValidationError('Token proofs are required');
  }
  if (token.proofs.length === 0) {
    throw new TokenValidationError('Token proofs are required');
  }
  for (const proof of token.proofs) {
    if (proof.amount == null) {
      throw new TokenValidationError('Token proofs must have a positive amount');
    }

    let amount: Amount;
    try {
      amount = Amount.from(proof.amount);
    } catch (error) {
      throw new TokenValidationError('Token proofs must have a positive amount', error);
    }

    if (amount.isZero()) {
      throw new TokenValidationError('Token proofs must have a positive amount');
    }
  }
}
