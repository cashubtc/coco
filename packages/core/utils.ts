import {
  Amount,
  CTSError,
  hashToCurveHex,
  OutputData,
  type AmountLike,
  type OutputDataLike,
  type Proof,
  type ProofState as MintProofState,
  type SerializedBlindedSignature,
  type SpendInfo,
  type Token,
} from '@cashu/cashu-ts';
import type { CoreProof, ProofState } from './types';
import type { Logger } from './logging/Logger.ts';
import { ProofValidationError, TokenValidationError } from './models/Error.ts';
import { copySpendInfo, outputSpendInfo } from './proofs/SpendInfo.ts';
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
  /** Wallet-private v3 spending material. Omitted on legacy outputs. */
  spendInfo?: SpendInfo;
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
  const spendInfo = outputSpendInfo(output);
  return {
    blindedMessage: {
      amount: serializeAmount(output.blindedMessage.amount),
      id: output.blindedMessage.id,
      B_: output.blindedMessage.B_,
    },
    blindingFactor: output.blindingFactor.toString(16),
    secret: uint8ArrayToHex(output.secret),
    ...(output.ephemeralE === undefined ? {} : { ephemeralE: output.ephemeralE }),
    ...(spendInfo && { spendInfo }),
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
    undefined,
    serialized.spendInfo && copySpendInfo(serialized.spendInfo),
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

export function assertProofStateInput(proof: ProofStateInput): void {
  if (typeof proof?.id !== 'string' || !proof.id)
    throw new ProofValidationError('Proof keyset id is required');
  if (typeof proof.secret !== 'string' || !proof.secret)
    throw new ProofValidationError('Proof secret is required');
  // cashu-ts otherwise treats a truncated hex v3 id as a legacy keyset.
  // Keep 12-char legacy v0 base64 IDs valid even if they happen to start with "02" and look hex.
  if (
    proof.id.length !== 12 &&
    proof.id.length !== 16 &&
    proof.id.length !== 66 &&
    /^02[0-9a-f]*$/i.test(proof.id)
  )
    throw new ProofValidationError('Invalid v3 proof keyset id length');
}

export function isValidCheckState(state: unknown): state is MintProofState['state'] {
  return state === 'UNSPENT' || state === 'PENDING' || state === 'SPENT';
}

/** The proof's own keyset selects the curve, even after the mint rotates. */
export function computeYHex(proof: ProofStateInput): string {
  assertProofStateInput(proof);
  try {
    return hashToCurveHex(proof.secret, proof.id);
  } catch (error) {
    if (error instanceof CTSError)
      throw new ProofValidationError('Invalid proof-state input', error);
    throw error;
  }
}

export function computeYHexForProofs(proofs: readonly ProofStateInput[]): string[] {
  return proofs.map(computeYHex);
}

/**
 * Normalize a mint URL to prevent duplicates from variations like:
 * - Trailing slashes: https://mint.com/ -> https://mint.com
 * - Case differences in hostname: https://MINT.com -> https://mint.com
 * - Default ports: https://mint.com:443 -> https://mint.com
 * - Redundant path segments: https://mint.com/./path -> https://mint.com/path
 */
export function normalizeMintUrl(mintUrl: string): string {
  const url = new URL(mintUrl);

  // URL constructor already lowercases hostname and normalizes path
  // Remove default ports
  if (
    (url.protocol === 'https:' && url.port === '443') ||
    (url.protocol === 'http:' && url.port === '80')
  ) {
    url.port = '';
  }

  // Build normalized URL without trailing slash
  let normalized = `${url.protocol}//${url.host}${url.pathname}`;

  // Remove trailing slash (but keep root path as just the origin)
  if (normalized.endsWith('/') && url.pathname !== '/') {
    normalized = normalized.slice(0, -1);
  } else if (url.pathname === '/') {
    // For root path, remove the trailing slash entirely
    normalized = `${url.protocol}//${url.host}`;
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
