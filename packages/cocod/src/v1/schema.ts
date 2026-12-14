import { z } from 'zod';

import type { CocodStatus } from '../runtime.js';
import { namedSchema, timestamp, type SchemaOutput } from './schema-nodes.js';

export type { RuntimeSchema } from './schema-nodes.js';

/** Stable error codes that v1 clients may branch on. */
export const V1_ERROR_CODES = [
  'unauthenticated',
  'forbidden',
  'invalid_request',
  'not_found',
  'method_not_allowed',
  'internal_error',
  'invalid_idempotency_key',
  'idempotency_key_conflict',
  'idempotency_capacity_exceeded',
  'wallet_already_configured',
  'wallet_not_configured',
  'passphrase_required',
  'wallet_unlock_failed',
  'session_transition_in_progress',
  'session_restart_required',
  'process_shutting_down',
  'wallet_locked',
  'session_stopped',
  'invalid_operation_state',
  'unsupported_behavior',
  'payment_request_unpayable',
  'operation_conflict',
  'mint_quote_claim_conflict',
  'output_keyset_inactive',
  'operation_in_progress',
  'operation_coordinated',
  'operation_result_not_available',
  'mint_unavailable',
  'mint_unreachable',
  'mint_rejected',
  'coco_error',
] as const;

/** Stable machine-readable code carried by every v1 error document. */
export type V1ErrorCode = (typeof V1_ERROR_CODES)[number];

const INTERFACE_VERSION = '1';
const daemon = z.object({ version: z.string(), interfaceVersion: z.literal(INTERFACE_VERSION) });
const cocoSession = z.object({
  state: z.enum(['stopped', 'starting', 'running', 'stopping', 'failed']),
  startedAt: timestamp.nullable(),
  lastFailure: z
    .object({ code: z.string(), message: z.string(), occurredAt: timestamp })
    .nullable(),
});

const status = z.union([
  z.object({ daemon, wallet: z.null(), seedAccess: z.null(), cocoSession }),
  z.object({
    daemon,
    wallet: z.object({ configuredAt: timestamp }),
    seedAccess: z.object({
      state: z.enum(['locked', 'available']),
      requiresPassphrase: z.boolean(),
    }),
    cocoSession,
  }),
]);

const secret = z.string().meta({ 'x-sensitive': true });
const passphraseRequest = z.strictObject({ passphrase: secret.optional() });

export const noBodySchema = namedSchema('NoBody', z.null());
export const healthSchema = namedSchema(
  'Health',
  z.object({
    status: z.literal('ok'),
    interfaceVersion: z.literal(INTERFACE_VERSION),
  }),
);
export const v1ErrorSchema = namedSchema(
  'Error',
  z.object({
    error: z.object({
      code: z.enum(V1_ERROR_CODES),
      message: z.string(),
      retryable: z.boolean(),
      details: z.looseObject({}).optional(),
    }),
  }),
);
export const lifecycleStatusSchema = namedSchema('LifecycleStatus', status);
export const initializeWalletRequestSchema = namedSchema(
  'InitializeWalletRequest',
  passphraseRequest,
);
export const walletRecoveryMaterialRequestSchema = namedSchema(
  'WalletRecoveryMaterialRequest',
  passphraseRequest,
);
export const startSessionRequestSchema = namedSchema('StartSessionRequest', passphraseRequest);
export const stopSessionRequestSchema = namedSchema('StopSessionRequest', z.strictObject({}));
export const processShutdownRequestSchema = namedSchema(
  'ProcessShutdownRequest',
  z.strictObject({}),
);
export const initializeWalletResponseSchema = namedSchema(
  'InitializeWalletResponse',
  z.object({ generatedMnemonic: secret, status }),
);
export const walletRecoveryMaterialResponseSchema = namedSchema(
  'WalletRecoveryMaterialResponse',
  z.object({ mnemonic: secret }),
);
export const processShutdownResponseSchema = namedSchema(
  'ProcessShutdownResponse',
  z.object({ status: z.literal('stopping') }),
);

export type V1ErrorDocument = SchemaOutput<typeof v1ErrorSchema>;
export type HealthDocument = SchemaOutput<typeof healthSchema>;
export type LifecycleStatusDocument = SchemaOutput<typeof lifecycleStatusSchema>;
export type InitializeWalletRequest = SchemaOutput<typeof initializeWalletRequestSchema>;
export type WalletRecoveryMaterialRequest = SchemaOutput<
  typeof walletRecoveryMaterialRequestSchema
>;
export type StartSessionRequest = SchemaOutput<typeof startSessionRequestSchema>;
export type StopSessionRequest = SchemaOutput<typeof stopSessionRequestSchema>;
export type ProcessShutdownRequest = SchemaOutput<typeof processShutdownRequestSchema>;
export type InitializeWalletResponseDocument = SchemaOutput<typeof initializeWalletResponseSchema>;
export type WalletRecoveryMaterialResponseDocument = SchemaOutput<
  typeof walletRecoveryMaterialResponseSchema
>;
export type ProcessShutdownResponseDocument = SchemaOutput<typeof processShutdownResponseSchema>;

/** Maps runtime-owned lifecycle state to its safe v1 representation. */
export function toLifecycleStatusDocument(
  status: CocodStatus,
  daemonVersion: string,
): LifecycleStatusDocument {
  const daemon = { version: daemonVersion, interfaceVersion: INTERFACE_VERSION } as const;
  const { wallet, seedAccess, cocoSession } = status;
  if (!wallet && !seedAccess) return { daemon, wallet, seedAccess, cocoSession };
  if (!wallet || !seedAccess) throw new Error('Wallet configuration and seed access disagree');
  return { daemon, wallet: { configuredAt: wallet.configuredAt }, seedAccess, cocoSession };
}
