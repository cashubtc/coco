import { z } from 'zod';

import {
  amount,
  identifier,
  mintUrl,
  namedSchema,
  page,
  timestamp,
  unit,
  type SchemaOutput,
} from '../schema-nodes.js';

const balance = z.object({
  mintUrl,
  unit,
  spendable: amount,
  reserved: amount,
  total: amount,
});
export type BalanceDocument = z.output<typeof balance>;
export const balancesSchema = namedSchema('Balances', z.object({ items: z.array(balance) }));
export type BalancesDocument = SchemaOutput<typeof balancesSchema>;

const knownMint = z.object({
  mintUrl,
  name: z.string(),
  trusted: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const knownMintSchema = namedSchema('KnownMint', knownMint);
export type KnownMintDocument = SchemaOutput<typeof knownMintSchema>;
export const knownMintsSchema = namedSchema('KnownMints', z.object({ items: z.array(knownMint) }));
export type KnownMintsDocument = SchemaOutput<typeof knownMintsSchema>;

export const registerMintRequestSchema = namedSchema(
  'RegisterMintRequest',
  z.strictObject({ mintUrl, trusted: z.boolean().optional() }),
);
export type RegisterMintRequest = SchemaOutput<typeof registerMintRequestSchema>;

export const mintTrustRequestSchema = namedSchema('MintTrustRequest', z.strictObject({ mintUrl }));
export type MintTrustRequest = SchemaOutput<typeof mintTrustRequestSchema>;

/** Mint information and method options are open-ended, Mint-supplied JSON. */
export const mintInformationSchema = namedSchema(
  'MintInformation',
  z.object({ mintUrl, info: z.record(z.string(), z.unknown()) }),
);
export type MintInformationDocument = SchemaOutput<typeof mintInformationSchema>;

const paymentMethodCapability = z.object({
  operation: z.enum(['mint', 'melt']),
  nut: z.literal([4, 5]),
  method: z.string(),
  unit,
  minAmount: amount.nullish(),
  maxAmount: amount.nullish(),
  options: z.unknown().optional(),
});
export type PaymentMethodCapabilityDocument = z.output<typeof paymentMethodCapability>;
export const paymentMethodCapabilitiesSchema = namedSchema(
  'PaymentMethodCapabilities',
  z.object({ mintUrl, items: z.array(paymentMethodCapability) }),
);
export type PaymentMethodCapabilitiesDocument = SchemaOutput<
  typeof paymentMethodCapabilitiesSchema
>;

/** History and history notifications share the same projection, including legacy entries. */
export const historyEntry = z.object({
  id: identifier,
  type: z.enum(['mint', 'melt', 'send', 'receive']),
  source: z.enum(['operation', 'legacy']),
  operationId: identifier.optional(),
  quoteId: identifier.optional(),
  state: z.string(),
  mintUrl: z.string(),
  unit,
  amount,
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const historySchema = namedSchema('History', historyEntry);
export type HistoryDocument = SchemaOutput<typeof historySchema>;
export const historyPageSchema = namedSchema('HistoryPage', page(historyEntry));
