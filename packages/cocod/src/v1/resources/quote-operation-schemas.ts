import { z } from 'zod';

import {
  amount,
  identifier,
  mintUrl,
  namedSchema,
  page,
  positiveAmount,
  sensitiveString,
  timestamp,
  unit,
  type SchemaOutput,
} from '../schema-nodes.js';

export const QUOTE_METHODS = ['bolt11', 'bolt12', 'onchain'] as const;
const method = z.enum(QUOTE_METHODS);
export type QuoteMethod = z.output<typeof method>;

const quoteReference = z.object({ mintUrl, quoteId: identifier });
export type QuoteReferenceDocument = z.output<typeof quoteReference>;
const quoteFields = {
  ...quoteReference.shape,
  method,
  request: z.string(),
  unit,
  createdAt: timestamp,
  updatedAt: timestamp,
};

const mintOptions = { unit: unit.optional(), mintUrl: mintUrl.optional() };
export const createMintQuoteRequestSchema = namedSchema(
  'CreateMintQuoteRequest',
  z.discriminatedUnion('method', [
    z.strictObject({
      method: z.literal('bolt11'),
      amount: positiveAmount,
      ...mintOptions,
      locked: z.boolean().optional(),
    }),
    z.strictObject({
      method: z.literal('bolt12'),
      amount: positiveAmount.optional(),
      ...mintOptions,
      description: z.string().max(1024).optional(),
    }),
    z.strictObject({ method: z.literal('onchain'), ...mintOptions }),
  ]),
);
export type CreateMintQuoteRequest = SchemaOutput<typeof createMintQuoteRequestSchema>;

/** Only stateful (BOLT11) Quotes report a state. */
const mintQuote = z.object({
  type: z.literal('mint'),
  ...quoteFields,
  amount: amount.optional(),
  amountPaid: amount,
  amountIssued: amount,
  reusable: z.boolean(),
  state: z.enum(['UNPAID', 'PAID', 'ISSUED']).optional(),
  expiry: timestamp.nullable(),
});
export const mintQuoteSchema = namedSchema('MintQuote', mintQuote);
export type MintQuoteDocument = SchemaOutput<typeof mintQuoteSchema>;
export const pendingMintQuotesSchema = namedSchema('PendingMintQuotes', page(mintQuote));

const amountSats = positiveAmount.describe(
  'Payment amount in satoshis, independent of the ecash unit that funds the payment.',
);
const meltOptions = {
  unit: unit
    .describe('Ecash unit that funds the payment and denominates the Quote amounts (default sat).')
    .optional(),
  mintUrl: mintUrl.optional(),
};
export const createMeltQuoteRequestSchema = namedSchema(
  'CreateMeltQuoteRequest',
  z.discriminatedUnion('method', [
    z.strictObject({
      method: z.literal('bolt11'),
      invoice: sensitiveString,
      amountSats: amountSats.optional(),
      ...meltOptions,
    }),
    z.strictObject({
      method: z.literal('bolt12'),
      offer: sensitiveString,
      amountSats: amountSats.optional(),
      ...meltOptions,
    }),
    z.strictObject({
      method: z.literal('onchain'),
      address: sensitiveString,
      amountSats,
      ...meltOptions,
    }),
  ]),
);
export type CreateMeltQuoteRequest = SchemaOutput<typeof createMeltQuoteRequestSchema>;

const feeIndex = z.int().nonnegative();
const meltFeeOption = z.object({
  feeIndex,
  feeReserve: amount,
  estimatedBlocks: z.int().nonnegative(),
});
export type MeltFeeOptionDocument = z.output<typeof meltFeeOption>;
const meltQuote = z.object({
  type: z.literal('melt'),
  ...quoteFields,
  amount,
  state: z.enum(['UNPAID', 'PENDING', 'PAID']),
  feeReserve: amount.optional(),
  feeOptions: z.array(meltFeeOption).optional(),
  expiry: timestamp,
});
export const meltQuoteSchema = namedSchema('MeltQuote', meltQuote);
export type MeltQuoteDocument = SchemaOutput<typeof meltQuoteSchema>;
export const pendingMeltQuotesSchema = namedSchema('PendingMeltQuotes', page(meltQuote));

const operationFields = {
  id: identifier,
  mintUrl,
  method,
  unit,
  createdAt: timestamp,
  updatedAt: timestamp,
};
export const prepareMintOperationRequestSchema = namedSchema(
  'PrepareMintOperationRequest',
  z.strictObject({ ...quoteReference.shape, amount: positiveAmount }),
);
export type PrepareMintOperationRequest = SchemaOutput<typeof prepareMintOperationRequestSchema>;

const mintOperation = z.object({
  type: z.literal('mint'),
  ...operationFields,
  state: z.enum(['init', 'pending', 'executing', 'finalized', 'failed']),
  amount,
  quote: quoteReference,
  expiry: timestamp.nullish(),
  failure: z
    .object({
      code: z.string().optional(),
      retryable: z.boolean().optional(),
      observedAt: timestamp,
    })
    .optional(),
});
export const mintOperationSchema = namedSchema('MintOperation', mintOperation);
export type MintOperationDocument = SchemaOutput<typeof mintOperationSchema>;
export const mintOperationsSchema = namedSchema('MintOperations', page(mintOperation));

export const prepareMeltOperationRequestSchema = namedSchema(
  'PrepareMeltOperationRequest',
  z.strictObject({ ...quoteReference.shape, feeIndex: feeIndex.optional() }),
);
export type PrepareMeltOperationRequest = SchemaOutput<typeof prepareMeltOperationRequestSchema>;
const meltOperation = z.object({
  type: z.literal('melt'),
  ...operationFields,
  state: z.enum([
    'init',
    'prepared',
    'executing',
    'pending',
    'failed',
    'finalized',
    'rolling_back',
    'rolled_back',
  ]),
  quote: quoteReference.optional(),
  amount: amount.optional(),
  feeReserve: amount.optional(),
  swapFee: amount.optional(),
  inputAmount: amount.optional(),
  needsSwap: z.boolean().optional(),
  feeIndex: feeIndex.optional(),
  changeAmount: amount.optional(),
  effectiveFee: amount.optional(),
});
export const meltOperationSchema = namedSchema('MeltOperation', meltOperation);
export type MeltOperationDocument = SchemaOutput<typeof meltOperationSchema>;
export const meltOperationsSchema = namedSchema('MeltOperations', page(meltOperation));

const meltResult = z.xor([
  z.object({ preimage: sensitiveString }),
  z.object({ outpoint: z.string().min(1) }),
]);
export const meltResultSchema = namedSchema('MeltResult', meltResult);
export type MeltResultDocument = SchemaOutput<typeof meltResultSchema>;
export const executeMeltOperationResponseSchema = namedSchema(
  'ExecuteMeltOperationResponse',
  z.object({ operation: meltOperation, result: meltResult.optional() }),
);
export type ExecuteMeltOperationResponse = SchemaOutput<typeof executeMeltOperationResponseSchema>;
