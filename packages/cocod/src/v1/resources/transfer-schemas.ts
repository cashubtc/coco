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

const directSend = z.strictObject({
  amount: positiveAmount,
  unit: unit.optional(),
  mintUrl: mintUrl.optional(),
  forceSwap: z.boolean().optional(),
});
const requestedSend = z
  .strictObject({
    source: z.strictObject({ type: z.literal('payment-request'), request: sensitiveString }),
    mintUrl: mintUrl.optional(),
    amount: positiveAmount.optional(),
    unit: unit.optional(),
  })
  .refine((input) => input.unit === undefined || input.amount !== undefined)
  .meta({ dependentRequired: { unit: ['amount'] } });
export const prepareSendOperationRequestSchema = namedSchema(
  'PrepareSendOperationRequest',
  z.union([directSend, requestedSend]),
);
export type PrepareSendOperationRequest = SchemaOutput<typeof prepareSendOperationRequestSchema>;

const transferFields = {
  id: identifier,
  mintUrl,
  unit,
  amount,
  fee: amount.optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
};
const sendOperation = z.object({
  type: z.literal('send'),
  ...transferFields,
  state: z.enum([
    'init',
    'prepared',
    'executing',
    'pending',
    'finalized',
    'rolling_back',
    'rolled_back',
  ]),
  method: z.enum(['default', 'p2pk']),
  inputAmount: amount.optional(),
  needsSwap: z.boolean().optional(),
});
export const sendOperationSchema = namedSchema('SendOperation', sendOperation);
export type SendOperationDocument = SchemaOutput<typeof sendOperationSchema>;
export const sendOperationsSchema = namedSchema('SendOperations', page(sendOperation));

/** The encoded token carries bearer value and only appears in administrative responses. */
const sendResult = z.object({ token: sensitiveString });
export const sendResultSchema = namedSchema('SendResult', sendResult);
export type SendResultDocument = SchemaOutput<typeof sendResultSchema>;
export const executeSendOperationResponseSchema = namedSchema(
  'ExecuteSendOperationResponse',
  z.object({ operation: sendOperation, result: sendResult }),
);
export type ExecuteSendOperationResponse = SchemaOutput<typeof executeSendOperationResponseSchema>;

export const prepareReceiveOperationRequestSchema = namedSchema(
  'PrepareReceiveOperationRequest',
  z.strictObject({ token: sensitiveString }),
);
export type PrepareReceiveOperationRequest = SchemaOutput<
  typeof prepareReceiveOperationRequestSchema
>;

const receiveOperation = z.object({
  type: z.literal('receive'),
  ...transferFields,
  state: z.enum(['init', 'prepared', 'executing', 'finalized', 'rolled_back']),
});
export const receiveOperationSchema = namedSchema('ReceiveOperation', receiveOperation);
export type ReceiveOperationDocument = SchemaOutput<typeof receiveOperationSchema>;
export const receiveOperationsSchema = namedSchema('ReceiveOperations', page(receiveOperation));

export const evaluatePaymentRequestRequestSchema = namedSchema(
  'EvaluatePaymentRequestRequest',
  z.strictObject({ request: sensitiveString }),
);
export type EvaluatePaymentRequestRequest = SchemaOutput<
  typeof evaluatePaymentRequestRequestSchema
>;
export const paymentRequestEvaluationSchema = namedSchema(
  'PaymentRequestEvaluation',
  z.object({
    amount: amount.optional(),
    unit,
    transport: z.object({ type: z.enum(['inband', 'http', 'nostr']) }),
    allowedMints: z.array(z.string()),
    payableMints: z.array(mintUrl),
    spendingCondition: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('P2PK') }),
        z.object({ kind: z.enum(['unsupported', 'malformed']), nut10Kind: z.string() }),
      ])
      .optional(),
  }),
);
export type PaymentRequestEvaluationDocument = SchemaOutput<typeof paymentRequestEvaluationSchema>;
