import type { PostgresDatabase, PostgresTransaction } from './database.ts';
import { resolveSqlState } from './database.ts';
import {
  DEFAULT_RLS_GUC,
  DEFAULT_SCHEMA,
  quoteIdent,
  quoteLiteral,
  validateGucName,
  validateRoleName,
  validateSchemaName,
} from './scope.ts';

export const POSTGRES_SCHEMA_VERSION = 1;

/** Apply pending migrations, require an existing schema, or leave setup to the host. */
export type PostgresMigrationMode = 'auto' | 'verify' | 'skip';

export interface MigratePostgresSchemaOptions {
  /** Schema containing the Coco tables. Defaults to public. */
  readonly schema?: string;
  /** Transaction-local setting used by every wallet policy. Defaults to coco.wallet_id. */
  readonly guc?: string;
  /** Existing runtime role to grant access to, including on subsequent migrations. */
  readonly runtimeRole?: string;
}

// Definitions are in creation order, with the shared wallet_id column added below.
const tables = {
  coco_cashu_mints: `
    mint_url TEXT NOT NULL,
    name TEXT NOT NULL,
    mint_info TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    trusted BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (wallet_id, mint_url)`,
  coco_cashu_keysets: `
    mint_url TEXT NOT NULL,
    id TEXT NOT NULL,
    keypairs TEXT NOT NULL,
    active BOOLEAN NOT NULL,
    fee_ppk BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    unit TEXT,
    final_expiry BIGINT,
    PRIMARY KEY (wallet_id, mint_url, id)`,
  coco_cashu_counters: `
    mint_url TEXT NOT NULL,
    keyset_id TEXT NOT NULL,
    counter BIGINT NOT NULL,
    PRIMARY KEY (wallet_id, mint_url, keyset_id)`,
  coco_cashu_keypairs: `
    public_key TEXT NOT NULL,
    secret_key TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    derivation_index BIGINT,
    purpose TEXT NOT NULL DEFAULT 'p2pk',
    PRIMARY KEY (wallet_id, public_key)`,
  coco_cashu_auth_sessions: `
    mint_url TEXT NOT NULL,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    expires_at BIGINT NOT NULL,
    scope TEXT,
    bat_pool_json TEXT,
    PRIMARY KEY (wallet_id, mint_url)`,
  coco_cashu_mint_quotes: `
    mint_url TEXT NOT NULL,
    quote TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('UNPAID', 'PAID', 'ISSUED')),
    request TEXT NOT NULL,
    amount TEXT NOT NULL,
    unit TEXT NOT NULL,
    expiry BIGINT,
    pubkey TEXT,
    PRIMARY KEY (wallet_id, mint_url, quote)`,
  coco_cashu_history: `
    id TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    mint_url TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('mint', 'melt', 'send', 'receive')),
    unit TEXT NOT NULL,
    amount TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    quote_id TEXT,
    state TEXT,
    payment_request TEXT,
    token_json TEXT,
    metadata TEXT,
    operation_id TEXT,
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_send_operations: `
    id TEXT NOT NULL,
    mint_url TEXT NOT NULL,
    amount TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'sat',
    state TEXT NOT NULL CHECK (state IN (
      'init', 'prepared', 'executing', 'pending', 'finalized', 'rolling_back', 'rolled_back'
    )),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    error TEXT,
    needs_swap BOOLEAN,
    fee TEXT,
    input_amount TEXT,
    input_proof_secrets_json TEXT,
    output_data_json TEXT,
    method TEXT NOT NULL,
    method_data_json TEXT NOT NULL,
    token_json TEXT,
    revision BIGINT NOT NULL DEFAULT 0 CHECK (revision >= 0),
    execution_memo TEXT,
    reclaim_data_json TEXT,
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_melt_operations: `
    id TEXT NOT NULL,
    mint_url TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN (
      'init', 'prepared', 'executing', 'pending', 'finalized', 'rolling_back', 'rolled_back'
    )),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    error TEXT,
    method TEXT NOT NULL,
    method_data_json TEXT NOT NULL,
    quote_id TEXT,
    amount TEXT,
    fee_reserve TEXT,
    swap_fee TEXT,
    needs_swap BOOLEAN,
    input_amount TEXT,
    input_proof_secrets_json TEXT,
    change_output_data_json TEXT,
    swap_output_data_json TEXT,
    change_amount TEXT,
    effective_fee TEXT,
    finalized_data_json TEXT,
    unit TEXT,
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_receive_operations: `
    id TEXT NOT NULL,
    mint_url TEXT NOT NULL,
    amount TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('init', 'prepared', 'executing', 'finalized', 'rolled_back')),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    error TEXT,
    fee TEXT,
    input_proofs_json TEXT NOT NULL,
    output_data_json TEXT,
    unit TEXT NOT NULL DEFAULT 'sat',
    source_json TEXT,
    revision BIGINT NOT NULL DEFAULT 0 CHECK (revision >= 0),
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_mint_operations: `
    id TEXT NOT NULL,
    mint_url TEXT NOT NULL,
    quote_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('init', 'pending', 'executing', 'finalized', 'failed')),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    error TEXT,
    method TEXT NOT NULL,
    method_data_json TEXT NOT NULL,
    amount TEXT,
    unit TEXT,
    request TEXT,
    expiry BIGINT,
    pubkey TEXT,
    last_observed_remote_state TEXT,
    last_observed_remote_state_at BIGINT,
    terminal_failure_json TEXT,
    output_data_json TEXT,
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_payment_request_receive_operations: `
    id TEXT NOT NULL,
    request_id TEXT,
    encoded_request TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'completed', 'cancelled')),
    transport TEXT NOT NULL CHECK (transport IN ('inband', 'nostr', 'post')),
    amount TEXT NOT NULL,
    unit TEXT NOT NULL,
    mints_json TEXT NOT NULL,
    single_use BOOLEAN NOT NULL,
    description TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    error TEXT,
    completed_at BIGINT,
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_payment_request_receive_attempts: `
    id TEXT NOT NULL,
    request_operation_id TEXT NOT NULL,
    request_id TEXT,
    transport TEXT NOT NULL CHECK (transport IN ('inband', 'nostr', 'post')),
    transport_message_id TEXT,
    payload_hash TEXT NOT NULL,
    sender_pubkey TEXT,
    memo TEXT,
    mint_url TEXT NOT NULL,
    unit TEXT NOT NULL,
    gross_amount TEXT NOT NULL,
    fee TEXT,
    net_amount TEXT,
    receive_operation_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('received', 'validating', 'receiving', 'finalized', 'rejected')),
    error TEXT,
    payload_json TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_melt_quotes: `
    mint_url TEXT NOT NULL,
    method TEXT NOT NULL,
    quote_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('UNPAID', 'PENDING', 'PAID')),
    request TEXT NOT NULL,
    amount TEXT NOT NULL,
    unit TEXT NOT NULL,
    expiry BIGINT NOT NULL,
    fee_reserve TEXT,
    payment_preimage TEXT,
    fee_options_json TEXT,
    outpoint TEXT,
    change_json TEXT,
    last_observed_remote_state TEXT,
    last_observed_remote_state_at BIGINT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (wallet_id, mint_url, method, quote_id)`,
  coco_cashu_canonical_mint_quotes: `
    mint_url TEXT NOT NULL,
    method TEXT NOT NULL,
    quote_id TEXT NOT NULL,
    state TEXT CHECK (state IS NULL OR state IN ('UNPAID', 'PAID', 'ISSUED')),
    request TEXT NOT NULL,
    amount TEXT,
    unit TEXT NOT NULL,
    expiry BIGINT,
    pubkey TEXT,
    quote_data_json TEXT NOT NULL DEFAULT '{}',
    last_observed_remote_state TEXT,
    last_observed_remote_state_at BIGINT,
    reusable BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    amount_paid TEXT NOT NULL DEFAULT '0',
    amount_issued TEXT NOT NULL DEFAULT '0',
    remote_updated_at BIGINT,
    PRIMARY KEY (wallet_id, mint_url, method, quote_id)`,
  coco_cashu_keypair_derivation_allocations: `
    purpose TEXT NOT NULL,
    last_allocated_index BIGINT NOT NULL CHECK (last_allocated_index BETWEEN -1 AND 2147483647),
    PRIMARY KEY (wallet_id, purpose)`,
  coco_cashu_mint_swap_operations: `
    id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN (
      'preparing', 'prepared', 'source_pending', 'destination_funded', 'destination_pending',
      'completed', 'cancelled', 'failed', 'needs_attention'
    )),
    revision BIGINT NOT NULL CHECK (revision >= 0),
    next_attempt_at BIGINT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    source_quote_mint_url TEXT NOT NULL,
    source_quote_method TEXT NOT NULL,
    source_quote_id TEXT NOT NULL,
    destination_quote_mint_url TEXT NOT NULL,
    destination_quote_method TEXT NOT NULL,
    destination_quote_id TEXT NOT NULL,
    source_operation_id TEXT NOT NULL,
    destination_operation_id TEXT NOT NULL,
    record_json TEXT NOT NULL,
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_proofs: `
    mint_url TEXT NOT NULL,
    id TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'sat',
    amount TEXT NOT NULL,
    secret TEXT NOT NULL,
    c TEXT NOT NULL,
    dleq_json TEXT,
    witness_json TEXT,
    state TEXT NOT NULL CHECK (state IN ('inflight', 'pending', 'ready', 'spent')),
    created_at BIGINT NOT NULL,
    used_by_operation_id TEXT,
    created_by_operation_id TEXT,
    PRIMARY KEY (wallet_id, mint_url, secret)`,
  coco_cashu_batch_mint_operations: `
    id TEXT NOT NULL,
    mint_url TEXT NOT NULL,
    method TEXT NOT NULL,
    unit TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('executing', 'finalized', 'failed')),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    error TEXT,
    terminal_failure_json TEXT,
    output_data_json TEXT NOT NULL,
    PRIMARY KEY (wallet_id, id)`,
  coco_cashu_batch_mint_members: `
    operation_id TEXT NOT NULL,
    ordinal BIGINT NOT NULL CHECK (ordinal >= 0),
    mint_url TEXT NOT NULL,
    quote_id TEXT NOT NULL,
    amount TEXT NOT NULL,
    request TEXT NOT NULL,
    pubkey TEXT,
    PRIMARY KEY (wallet_id, operation_id, ordinal),
    UNIQUE (wallet_id, operation_id, mint_url, quote_id)`,
};

/** Wallet data deletion order. Delete batch members before their parent operations. */
export const WALLET_TABLES: readonly string[] = Object.keys(tables).reverse();

function indexes(schema: string): string[] {
  return [
    `CREATE INDEX idx_coco_cashu_keypairs_created_at
      ON ${schema}.coco_cashu_keypairs (wallet_id, created_at DESC)`,
    `CREATE INDEX idx_coco_cashu_keypairs_derivation_index
      ON ${schema}.coco_cashu_keypairs (wallet_id, derivation_index DESC)
      WHERE derivation_index IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_mint_quotes_state
      ON ${schema}.coco_cashu_mint_quotes (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_mint_quotes_mint
      ON ${schema}.coco_cashu_mint_quotes (wallet_id, mint_url)`,
    `CREATE INDEX idx_coco_cashu_history_mint_created_at
      ON ${schema}.coco_cashu_history (wallet_id, mint_url, created_at DESC)`,
    `CREATE INDEX idx_coco_cashu_history_mint_quote
      ON ${schema}.coco_cashu_history (wallet_id, mint_url, quote_id)`,
    `CREATE INDEX idx_coco_cashu_history_type
      ON ${schema}.coco_cashu_history (wallet_id, type)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_history_mint_operation_send
      ON ${schema}.coco_cashu_history (wallet_id, mint_url, operation_id)
      WHERE type = 'send' AND operation_id IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_send_operations_state
      ON ${schema}.coco_cashu_send_operations (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_send_operations_mint
      ON ${schema}.coco_cashu_send_operations (wallet_id, mint_url)`,
    `CREATE INDEX idx_coco_cashu_melt_operations_state
      ON ${schema}.coco_cashu_melt_operations (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_melt_operations_mint
      ON ${schema}.coco_cashu_melt_operations (wallet_id, mint_url)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_melt_operations_mint_quote
      ON ${schema}.coco_cashu_melt_operations (wallet_id, mint_url, quote_id)
      WHERE quote_id IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_receive_operations_state
      ON ${schema}.coco_cashu_receive_operations (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_receive_operations_mint
      ON ${schema}.coco_cashu_receive_operations (wallet_id, mint_url)`,
    `CREATE INDEX idx_coco_cashu_mint_operations_state
      ON ${schema}.coco_cashu_mint_operations (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_mint_operations_mint
      ON ${schema}.coco_cashu_mint_operations (wallet_id, mint_url)`,
    `CREATE INDEX idx_coco_cashu_mint_operations_mint_quote
      ON ${schema}.coco_cashu_mint_operations (wallet_id, mint_url, quote_id)
      WHERE quote_id IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_pr_receive_operations_state
      ON ${schema}.coco_cashu_payment_request_receive_operations (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_pr_receive_operations_request_id
      ON ${schema}.coco_cashu_payment_request_receive_operations (wallet_id, request_id)`,
    `CREATE INDEX idx_coco_cashu_pr_receive_attempts_request_operation
      ON ${schema}.coco_cashu_payment_request_receive_attempts (wallet_id, request_operation_id)`,
    `CREATE INDEX idx_coco_cashu_pr_receive_attempts_state
      ON ${schema}.coco_cashu_payment_request_receive_attempts (wallet_id, state)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_pr_receive_attempts_message
      ON ${schema}.coco_cashu_payment_request_receive_attempts (wallet_id, transport_message_id)
      WHERE transport_message_id IS NOT NULL`,
    `CREATE UNIQUE INDEX ux_coco_cashu_pr_receive_attempts_payload
      ON ${schema}.coco_cashu_payment_request_receive_attempts (wallet_id, request_operation_id, payload_hash)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_pr_receive_attempts_receive
      ON ${schema}.coco_cashu_payment_request_receive_attempts (wallet_id, receive_operation_id)
      WHERE receive_operation_id IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_send_operations_created_at
      ON ${schema}.coco_cashu_send_operations (wallet_id, created_at DESC, id DESC)`,
    `CREATE INDEX idx_coco_cashu_melt_operations_created_at
      ON ${schema}.coco_cashu_melt_operations (wallet_id, created_at DESC, id DESC)`,
    `CREATE INDEX idx_coco_cashu_mint_operations_created_at
      ON ${schema}.coco_cashu_mint_operations (wallet_id, created_at DESC, id DESC)`,
    `CREATE INDEX idx_coco_cashu_receive_operations_created_at
      ON ${schema}.coco_cashu_receive_operations (wallet_id, created_at DESC, id DESC)`,
    `CREATE INDEX idx_coco_cashu_history_created_at
      ON ${schema}.coco_cashu_history (wallet_id, created_at DESC, id DESC)`,
    `CREATE INDEX idx_coco_cashu_history_type_operation
      ON ${schema}.coco_cashu_history (wallet_id, type, operation_id)
      WHERE operation_id IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_mint_operations_mint_method_quote
      ON ${schema}.coco_cashu_mint_operations (wallet_id, mint_url, method, quote_id)
      WHERE quote_id IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_melt_quotes_state
      ON ${schema}.coco_cashu_melt_quotes (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_melt_quotes_mint
      ON ${schema}.coco_cashu_melt_quotes (wallet_id, mint_url)`,
    `CREATE INDEX idx_coco_cashu_melt_quotes_method
      ON ${schema}.coco_cashu_melt_quotes (wallet_id, method)`,
    `CREATE INDEX idx_coco_cashu_canonical_mint_quotes_state
      ON ${schema}.coco_cashu_canonical_mint_quotes (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_canonical_mint_quotes_mint
      ON ${schema}.coco_cashu_canonical_mint_quotes (wallet_id, mint_url)`,
    `CREATE INDEX idx_coco_cashu_canonical_mint_quotes_method
      ON ${schema}.coco_cashu_canonical_mint_quotes (wallet_id, method)`,
    `CREATE INDEX idx_coco_cashu_keypairs_purpose_created_at
      ON ${schema}.coco_cashu_keypairs (wallet_id, purpose, created_at DESC)`,
    `CREATE INDEX idx_coco_cashu_keypairs_purpose_derivation_index
      ON ${schema}.coco_cashu_keypairs (wallet_id, purpose, derivation_index DESC)
      WHERE derivation_index IS NOT NULL`,
    `CREATE UNIQUE INDEX ux_coco_cashu_canonical_mint_quotes_identity
      ON ${schema}.coco_cashu_canonical_mint_quotes (wallet_id, mint_url, quote_id)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_melt_quotes_identity
      ON ${schema}.coco_cashu_melt_quotes (wallet_id, mint_url, quote_id)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_mint_swap_source_quote
      ON ${schema}.coco_cashu_mint_swap_operations (wallet_id, source_quote_mint_url, source_quote_method, source_quote_id)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_mint_swap_destination_quote
      ON ${schema}.coco_cashu_mint_swap_operations (wallet_id, destination_quote_mint_url, destination_quote_method, destination_quote_id)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_mint_swap_source_child
      ON ${schema}.coco_cashu_mint_swap_operations (wallet_id, source_operation_id)`,
    `CREATE UNIQUE INDEX ux_coco_cashu_mint_swap_destination_child
      ON ${schema}.coco_cashu_mint_swap_operations (wallet_id, destination_operation_id)`,
    `CREATE INDEX idx_coco_cashu_mint_swap_state_revision
      ON ${schema}.coco_cashu_mint_swap_operations (wallet_id, state, revision)`,
    `CREATE INDEX idx_coco_cashu_mint_swap_state_due
      ON ${schema}.coco_cashu_mint_swap_operations (wallet_id, state, next_attempt_at, created_at, id)`,
    `CREATE INDEX idx_coco_cashu_proofs_state
      ON ${schema}.coco_cashu_proofs (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_proofs_mint_state
      ON ${schema}.coco_cashu_proofs (wallet_id, mint_url, state)`,
    `CREATE INDEX idx_coco_cashu_proofs_mint_id_state
      ON ${schema}.coco_cashu_proofs (wallet_id, mint_url, id, state)`,
    `CREATE INDEX idx_coco_cashu_proofs_mint_unit_state
      ON ${schema}.coco_cashu_proofs (wallet_id, mint_url, unit, state)`,
    `CREATE INDEX idx_coco_cashu_proofs_mint_unit_id_state
      ON ${schema}.coco_cashu_proofs (wallet_id, mint_url, unit, id, state)`,
    `CREATE INDEX idx_coco_cashu_proofs_unit_state
      ON ${schema}.coco_cashu_proofs (wallet_id, unit, state)`,
    `CREATE INDEX idx_coco_cashu_proofs_used_by_op
      ON ${schema}.coco_cashu_proofs (wallet_id, used_by_operation_id)
      WHERE used_by_operation_id IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_proofs_created_by_op
      ON ${schema}.coco_cashu_proofs (wallet_id, created_by_operation_id)
      WHERE created_by_operation_id IS NOT NULL`,
    `CREATE INDEX idx_coco_cashu_batch_mint_operations_state
      ON ${schema}.coco_cashu_batch_mint_operations (wallet_id, state)`,
    `CREATE INDEX idx_coco_cashu_batch_mint_members_quote
      ON ${schema}.coco_cashu_batch_mint_members (wallet_id, mint_url, quote_id)`,
  ];
}

async function createBaseline(tx: PostgresTransaction, schema: string, guc: string): Promise<void> {
  const wallet = `NULLIF(current_setting(${quoteLiteral(guc)}, true), '')`;
  for (const [name, columns] of Object.entries(tables)) {
    const table = `${schema}.${quoteIdent(name)}`;
    await tx.query(`CREATE TABLE ${table} (
      wallet_id TEXT NOT NULL DEFAULT ${wallet},${columns}
    )`);
    await tx.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    await tx.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    await tx.query(`DROP POLICY IF EXISTS coco_wallet_isolation ON ${table}`);
    await tx.query(`CREATE POLICY coco_wallet_isolation ON ${table} FOR ALL TO PUBLIC
      USING (wallet_id = ${wallet}) WITH CHECK (wallet_id = ${wallet})`);
  }

  await tx.query(`ALTER TABLE ${schema}.coco_cashu_batch_mint_members
    ADD FOREIGN KEY (wallet_id, operation_id)
    REFERENCES ${schema}.coco_cashu_batch_mint_operations (wallet_id, id) ON DELETE CASCADE`);
  for (const statement of indexes(schema)) await tx.query(statement);
}

async function grantRuntimeAccess(
  tx: PostgresTransaction,
  schema: string,
  role: string,
): Promise<void> {
  await tx.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  await tx.query(`GRANT SELECT ON ${schema}.coco_cashu_migrations TO ${role}`);
  for (const name of WALLET_TABLES) {
    await tx.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.${quoteIdent(name)} TO ${role}`,
    );
  }
}

// A different setting would leave the installed defaults and policies reading the wrong wallet.
async function hasBaseline(tx: PostgresTransaction, schema: string, guc: string): Promise<boolean> {
  const { rows } = await tx.query<{ version: number; guc: string }>(
    `SELECT version, guc FROM ${schema}.coco_cashu_migrations ORDER BY version DESC LIMIT 1`,
  );
  const latest = rows[0];
  if (!latest) return false;
  if (latest.version !== POSTGRES_SCHEMA_VERSION) {
    throw new Error(
      `Expected Coco schema version ${POSTGRES_SCHEMA_VERSION} in ${schema}, found ${latest.version}`,
    );
  }
  if (latest.guc !== guc) throw new Error(`Coco schema ${schema} uses a different wallet setting`);
  return true;
}

/** Install the schema atomically under a schema-wide lock. Reapply grants on every call. */
export async function migratePostgresSchema(
  database: PostgresDatabase,
  {
    schema = DEFAULT_SCHEMA,
    guc = DEFAULT_RLS_GUC,
    runtimeRole,
  }: MigratePostgresSchemaOptions = {},
): Promise<void> {
  validateSchemaName(schema);
  validateGucName(guc);
  if (runtimeRole !== undefined) validateRoleName(runtimeRole);
  const namespace = quoteIdent(schema);
  const migrations = `${namespace}.coco_cashu_migrations`;
  await database.transaction(
    async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `coco:migrate:${schema}`,
      ]);
      if (schema !== DEFAULT_SCHEMA) await tx.query(`CREATE SCHEMA IF NOT EXISTS ${namespace}`);
      await tx.query(`CREATE TABLE IF NOT EXISTS ${migrations} (
      version INTEGER PRIMARY KEY,
      guc TEXT NOT NULL,
      applied_at BIGINT NOT NULL DEFAULT floor(extract(epoch FROM now()))::bigint
    )`);
      if (!(await hasBaseline(tx, namespace, guc))) {
        await createBaseline(tx, namespace, guc);
        await tx.query(`INSERT INTO ${migrations} (version, guc) VALUES ($1, $2)`, [
          POSTGRES_SCHEMA_VERSION,
          guc,
        ]);
      }
      if (runtimeRole !== undefined)
        await grantRuntimeAccess(tx, namespace, quoteIdent(runtimeRole));
    },
    { isolationLevel: 'read committed' },
  );
}

/** Check the installed version and wallet setting using only migration table read access. */
export async function verifyPostgresSchema(
  database: PostgresDatabase,
  { schema = DEFAULT_SCHEMA, guc = DEFAULT_RLS_GUC }: MigratePostgresSchemaOptions = {},
): Promise<void> {
  validateSchemaName(schema);
  validateGucName(guc);
  try {
    if (await hasBaseline(database, quoteIdent(schema), guc)) return;
  } catch (error) {
    const state = resolveSqlState(database, error);
    if (state !== '42P01' && state !== '3F000') throw error;
    throw new Error(`Coco schema "${schema}" has not been migrated`, { cause: error });
  }
  throw new Error(`Coco schema "${schema}" has no applied migrations`);
}
