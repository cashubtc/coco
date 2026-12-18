import type {
  CoreProof,
  ProofRepository,
  ProofState,
  ProofUnitFilter,
} from '@cashu/coco-core/adapter';
import {
  DEFAULT_UNIT,
  deserializeAmount,
  normalizeMintUrl,
  normalizeUnit,
  serializeAmount,
  stringifyJson,
} from '@cashu/coco-core/adapter';
import type { PostgresTransaction, PostgresValue } from '../database.ts';
import type { PostgresScopedExecutor } from '../scope.ts';
import { getUnixTimeSeconds } from './utils.ts';

interface ProofRow {
  mint_url: string;
  id: string;
  unit: string | null;
  amount: string;
  secret: string;
  c: string;
  dleq_json: string | null;
  witness_json: string | null;
  state: ProofState;
  used_by_operation_id: string | null;
  created_by_operation_id: string | null;
}

const PROOF_COLUMNS = `mint_url, id, unit, amount, secret, c, dleq_json, witness_json,
  state, used_by_operation_id, created_by_operation_id`;

// Keep multi-row inserts below the parameter limit.
const INSERT_BATCH_SIZE = 900;

// Bind serialized lists as text so Bun.SQL doesn't JSON-encode the string a second time.
const SECRET_LIST = 'jsonb_array_elements_text($3::text::jsonb)';

function appendParams(params: PostgresValue[], values: PostgresValue[]): string {
  const first = params.length + 1;
  params.push(...values);
  return values.map((_, index) => `$${first + index}`).join(', ');
}

function rowToProof(row: ProofRow): CoreProof {
  return {
    mintUrl: row.mint_url,
    id: row.id,
    unit: normalizeUnit(row.unit ?? undefined, { defaultUnit: DEFAULT_UNIT }),
    amount: deserializeAmount(row.amount),
    secret: row.secret,
    C: row.c,
    ...(row.dleq_json ? { dleq: JSON.parse(row.dleq_json) } : {}),
    ...(row.witness_json ? { witness: JSON.parse(row.witness_json) } : {}),
    state: row.state,
    ...(row.used_by_operation_id ? { usedByOperationId: row.used_by_operation_id } : {}),
    ...(row.created_by_operation_id ? { createdByOperationId: row.created_by_operation_id } : {}),
  };
}

export class PostgresProofRepository implements ProofRepository {
  constructor(private readonly scope: PostgresScopedExecutor) {}

  async saveProofs(mintUrl: string, proofs: CoreProof[]): Promise<void> {
    if (!proofs?.length) return;
    const url = normalizeMintUrl(mintUrl);
    const now = getUnixTimeSeconds();
    const normalized = proofs.map((proof) => ({ ...proof, unit: normalizeUnit(proof.unit) }));
    const secrets = new Set<string>();
    for (const { secret } of normalized) {
      if (secrets.has(secret)) throw new Error(`Proof with secret already exists: ${secret}`);
      secrets.add(secret);
    }
    const table = this.scope.qualify('coco_cashu_proofs');
    await this.scope.runWrite(async (tx) => {
      const { rows } = await tx.query<{ secret: string }>(
        `SELECT secret FROM ${table}
         JOIN ${SECRET_LIST} WITH ORDINALITY AS requested(value, ordinal)
           ON secret = requested.value
         WHERE wallet_id = $1 AND mint_url = $2 ORDER BY requested.ordinal LIMIT 1`,
        [this.scope.walletId, url, stringifyJson([...secrets])],
      );
      if (rows[0]) throw new Error(`Proof with secret already exists: ${rows[0].secret}`);

      for (let i = 0; i < normalized.length; i += INSERT_BATCH_SIZE) {
        const params: PostgresValue[] = [this.scope.walletId, now, url];
        const values = normalized.slice(i, i + INSERT_BATCH_SIZE).map((proof) => {
          const fields = appendParams(params, [
            proof.id,
            proof.unit,
            serializeAmount(proof.amount),
            proof.secret,
            proof.C,
            proof.dleq ? stringifyJson(proof.dleq) : null,
            proof.witness ? stringifyJson(proof.witness) : null,
            proof.state,
            proof.usedByOperationId ?? null,
            proof.createdByOperationId ?? null,
          ]);
          return `($1, $2, $3, ${fields})`;
        });
        await tx.query(
          `INSERT INTO ${table} (wallet_id, created_at, ${PROOF_COLUMNS}) VALUES ${values.join(', ')}`,
          params,
        );
      }
    });
  }

  private async findProofs(
    condition: string,
    values: string[],
    filter?: ProofUnitFilter,
  ): Promise<CoreProof[]> {
    const params: PostgresValue[] = [this.scope.walletId, ...values];
    const units = [...(filter?.units ?? []), ...(filter?.unit ? [filter.unit] : [])];
    const uniqueUnits = [...new Set(units.map((unit) => normalizeUnit(unit)))];
    const unitFilter = uniqueUnits.length
      ? ` AND unit IN (${appendParams(params, uniqueUnits)})`
      : '';
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<ProofRow>(
        `SELECT ${PROOF_COLUMNS} FROM ${this.scope.qualify('coco_cashu_proofs')}
         WHERE wallet_id = $1 AND ${condition}${unitFilter}`,
        params,
      );
      return rows.map(rowToProof);
    });
  }

  async getReadyProofs(mintUrl: string, filter?: ProofUnitFilter): Promise<CoreProof[]> {
    return this.findProofs(
      "mint_url = $2 AND state = 'ready'",
      [normalizeMintUrl(mintUrl)],
      filter,
    );
  }

  async getInflightProofs(mintUrls?: string[], filter?: ProofUnitFilter): Promise<CoreProof[]> {
    if (!mintUrls?.length) return this.findProofs("state = 'inflight'", [], filter);
    const urls = mintUrls
      .map((url) => url.trim())
      .filter(Boolean)
      .map(normalizeMintUrl);
    if (!urls.length) return [];
    const uniqueUrls = [...new Set(urls)];
    const list = uniqueUrls.map((_, i) => `$${i + 2}`).join(', ');
    return this.findProofs(`state = 'inflight' AND mint_url IN (${list})`, uniqueUrls, filter);
  }

  async getAllReadyProofs(filter?: ProofUnitFilter): Promise<CoreProof[]> {
    return this.findProofs("state = 'ready'", [], filter);
  }

  async getProofsByKeysetId(
    mintUrl: string,
    keysetId: string,
    filter?: ProofUnitFilter,
  ): Promise<CoreProof[]> {
    return this.findProofs(
      "mint_url = $2 AND id = $3 AND state = 'ready'",
      [normalizeMintUrl(mintUrl), keysetId],
      filter,
    );
  }

  async getAvailableProofs(mintUrl: string, filter?: ProofUnitFilter): Promise<CoreProof[]> {
    return this.findProofs(
      "mint_url = $2 AND state = 'ready' AND used_by_operation_id IS NULL",
      [normalizeMintUrl(mintUrl)],
      filter,
    );
  }

  async getReservedProofs(): Promise<CoreProof[]> {
    return this.findProofs("state = 'ready' AND used_by_operation_id IS NOT NULL", []);
  }

  async getProofBySecret(mintUrl: string, secret: string): Promise<CoreProof | null> {
    const proofs = await this.findProofs('mint_url = $2 AND secret = $3', [
      normalizeMintUrl(mintUrl),
      secret,
    ]);
    return proofs[0] ?? null;
  }

  async getProofsBySecrets(mintUrl: string, secrets: string[]): Promise<CoreProof[]> {
    if (!secrets?.length) return [];
    return this.scope.runRead(async (tx) => {
      const { rows } = await tx.query<ProofRow>(
        `SELECT ${PROOF_COLUMNS} FROM ${this.scope.qualify('coco_cashu_proofs')}
         JOIN ${SECRET_LIST} WITH ORDINALITY AS requested(value, ordinal)
           ON secret = requested.value
         WHERE wallet_id = $1 AND mint_url = $2 ORDER BY requested.ordinal`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), stringifyJson([...new Set(secrets)])],
      );
      return rows.map(rowToProof);
    });
  }

  async getProofsByOperationId(mintUrl: string, operationId: string): Promise<CoreProof[]> {
    return this.findProofs(
      'mint_url = $2 AND (used_by_operation_id = $3 OR created_by_operation_id = $3)',
      [normalizeMintUrl(mintUrl), operationId],
    );
  }

  async deleteProofs(mintUrl: string, secrets: string[]): Promise<void> {
    if (!secrets?.length) return;
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_proofs')}
         USING ${SECRET_LIST} AS requested(value)
         WHERE wallet_id = $1 AND mint_url = $2 AND secret = requested.value`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), stringifyJson(secrets)],
      );
    });
  }

  async wipeProofsByKeysetId(mintUrl: string, keysetId: string): Promise<void> {
    await this.scope.runWrite(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.scope.qualify('coco_cashu_proofs')}
         WHERE wallet_id = $1 AND mint_url = $2 AND id = $3`,
        [this.scope.walletId, normalizeMintUrl(mintUrl), keysetId],
      );
    });
  }

  async reserveProofs(mintUrl: string, secrets: string[], operationId: string): Promise<void> {
    if (!secrets?.length) return;
    const url = normalizeMintUrl(mintUrl);
    const uniqueSecrets = [...new Set(secrets)];
    const secretList = stringifyJson(uniqueSecrets);
    await this.scope.runWrite(async (tx) => {
      // Validate the entire batch in request order before changing any ownership.
      const { rows } = await tx.query<Pick<ProofRow, 'secret' | 'state' | 'used_by_operation_id'>>(
        `SELECT secret, state, used_by_operation_id FROM ${this.scope.qualify('coco_cashu_proofs')}
         JOIN ${SECRET_LIST} AS requested(value) ON secret = requested.value
         WHERE wallet_id = $1 AND mint_url = $2 FOR UPDATE`,
        [this.scope.walletId, url, secretList],
      );
      const bySecret = new Map(rows.map((row) => [row.secret, row]));
      for (const secret of uniqueSecrets) {
        const row = bySecret.get(secret);
        if (!row) throw new Error(`Proof with secret not found: ${secret}`);
        if (row.state !== 'ready') throw new Error(`Proof is not ready, cannot reserve: ${secret}`);
        if (row.used_by_operation_id) {
          throw new Error(
            `Proof already reserved by operation ${row.used_by_operation_id}: ${secret}`,
          );
        }
      }
      await this.updateProofs(tx, url, secretList, 'used_by_operation_id', operationId);
    });
  }

  private async updateProofs(
    tx: PostgresTransaction,
    mintUrl: string,
    secretList: string,
    column: 'state' | 'created_by_operation_id' | 'used_by_operation_id',
    value: string | null,
  ): Promise<void> {
    await tx.query(
      `UPDATE ${this.scope.qualify('coco_cashu_proofs')} SET ${column} = $4
       FROM ${SECRET_LIST} AS requested(value)
       WHERE wallet_id = $1 AND mint_url = $2 AND secret = requested.value`,
      [this.scope.walletId, mintUrl, secretList, value],
    );
  }

  async setProofState(mintUrl: string, secrets: string[], state: ProofState): Promise<void> {
    if (!secrets?.length) return;
    await this.scope.runWrite(async (tx) => {
      await this.updateProofs(
        tx,
        normalizeMintUrl(mintUrl),
        stringifyJson(secrets),
        'state',
        state,
      );
    });
  }

  async releaseProofs(mintUrl: string, secrets: string[]): Promise<void> {
    if (!secrets?.length) return;
    await this.scope.runWrite(async (tx) => {
      await this.updateProofs(
        tx,
        normalizeMintUrl(mintUrl),
        stringifyJson(secrets),
        'used_by_operation_id',
        null,
      );
    });
  }

  async setCreatedByOperation(
    mintUrl: string,
    secrets: string[],
    operationId: string,
  ): Promise<void> {
    if (!secrets?.length) return;
    await this.scope.runWrite(async (tx) => {
      await this.updateProofs(
        tx,
        normalizeMintUrl(mintUrl),
        stringifyJson(secrets),
        'created_by_operation_id',
        operationId,
      );
    });
  }
}
