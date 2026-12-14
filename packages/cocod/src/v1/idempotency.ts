/** Keep successful results replayable for five minutes after the command completes. */
export const REPLAY_WINDOW_SECONDS = 300;

interface IdempotencyRecord<T> {
  readonly fingerprint: string;
  readonly result: Promise<T>;
  expiresAt: number;
}

/** Raised when one Idempotency-Key identifies two different validated commands. */
export class IdempotencyKeyConflictError extends Error {
  constructor() {
    super('The Idempotency-Key was already used for a different request');
    this.name = 'IdempotencyKeyConflictError';
  }
}

/** Every slot holds a pending command or a result still inside its replay window. */
export class IdempotencyCapacityError extends Error {
  constructor() {
    super('The process-local idempotency store is temporarily full');
    this.name = 'IdempotencyCapacityError';
  }
}

/**
 * Replays accepted process-local commands while retaining bounded records with opaque request
 * fingerprints. Failed commands are removed so the same key can be retried.
 */
export class ProcessLocalIdempotency {
  private readonly records = new Map<string, IdempotencyRecord<unknown>>();

  constructor(
    private readonly maxEntries = 1_024,
    private readonly now: () => number = () => performance.now(),
  ) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('maxEntries must be a positive safe integer');
    }
  }

  async execute<T>(
    key: string,
    requestIdentity: unknown,
    operation: () => Promise<T> | T,
  ): Promise<T> {
    const fingerprint = await fingerprintRequest(requestIdentity);
    const now = this.now();
    const existing = this.records.get(key) as IdempotencyRecord<T> | undefined;
    if (existing && existing.expiresAt > now) {
      if (existing.fingerprint !== fingerprint) {
        throw new IdempotencyKeyConflictError();
      }
      return existing.result;
    }

    if (this.records.size >= this.maxEntries) {
      for (const [id, record] of this.records) {
        if (record.expiresAt <= now) this.records.delete(id);
      }
      if (this.records.size >= this.maxEntries) throw new IdempotencyCapacityError();
    }
    const record: IdempotencyRecord<T> = {
      fingerprint,
      result: Promise.resolve().then(operation),
      expiresAt: Infinity,
    };
    this.records.set(key, record);
    try {
      const result = await record.result;
      record.expiresAt = this.now() + REPLAY_WINDOW_SECONDS * 1000;
      return result;
    } catch (error) {
      this.records.delete(key);
      throw error;
    }
  }
}

async function fingerprintRequest(value: unknown): Promise<string> {
  const serialized = stableSerialize(value);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized));
  return Buffer.from(digest).toString('hex');
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Idempotency request identity contains a non-finite number');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
      .join(',')}}`;
  }
  throw new Error('Idempotency request identity is not JSON-compatible');
}
