import { z } from 'zod';
import { identifier, mintUrl, namedSchema, timestamp, type SchemaOutput } from '../schema-nodes.js';
import { historyEntry } from './wallet-schemas.js';

/** Each event identifies a resource to refetch. History carries the safe HTTP projection. */
const mintIdentity = z.object({ mintUrl });
const resourceEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('history.updated'), timestamp, data: historyEntry }),
  z.object({
    type: z.literal('operation.updated'),
    timestamp,
    data: z.object({ operationType: historyEntry.shape.type, operationId: identifier, mintUrl }),
  }),
  z.object({
    type: z.literal('quote.updated'),
    timestamp,
    data: z.object({
      quoteType: z.enum(['mint', 'melt']),
      mintUrl,
      method: z.string(),
      quoteId: identifier,
    }),
  }),
  z.object({ type: z.literal('mint.updated'), timestamp, data: mintIdentity }),
  z.object({ type: z.literal('balance.updated'), timestamp, data: mintIdentity }),
]);
export const resourceEventSchema = namedSchema('ResourceEvent', resourceEvent);
export type ResourceEventDocument = SchemaOutput<typeof resourceEventSchema>;

const knownEventTypes = new Set<string>(
  resourceEvent.options.map((option) => option.shape.type.value),
);

/** A newer server may introduce an event family that this client cannot act on. */
export function parseClientEvent(value: unknown): ResourceEventDocument | undefined {
  if (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof value.type === 'string' &&
    !knownEventTypes.has(value.type)
  )
    return undefined;
  return resourceEventSchema.parse(value);
}
