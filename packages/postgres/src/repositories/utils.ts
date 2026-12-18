export type PostgresInt = string | number | bigint;

export function getUnixTimeSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Normalize PostgreSQL BIGINT / INTEGER column values returned as string, bigint, or number
 * across drivers (for example, `pg` returns int8 as string while `Bun.SQL` may return number/bigint).
 */
export function toNumber(value: PostgresInt, field = 'integer'): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Invalid safe integer for field "${field}": ${String(value)}`);
  }
  return num;
}

export function toOptionalNumber(
  value: PostgresInt | null | undefined,
  field = 'integer',
): number | undefined {
  if (value === null || value === undefined) return undefined;
  return toNumber(value, field);
}

export function hexToBytes(hexString: string): Uint8Array {
  if (!/^[0-9a-fA-F]+$/.test(hexString)) {
    throw new Error('Invalid hex string: contains non-hex characters');
  }
  if (hexString.length % 2 !== 0) {
    throw new Error(`Invalid hex string: odd length (${hexString.length})`);
  }
  const matches = hexString.match(/.{2}/g);
  if (!matches) {
    throw new Error('Failed to parse hex string');
  }
  return new Uint8Array(matches.map((byte) => parseInt(byte, 16)));
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function assertFieldPresent<T>(
  value: T | null | undefined,
  field: string,
  operationId: string,
): T {
  if (value === null || value === undefined) {
    throw new Error(`Invalid operation row ${operationId}: missing required field "${field}"`);
  }
  return value;
}
