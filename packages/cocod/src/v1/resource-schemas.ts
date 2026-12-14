import { z } from 'zod';

import { namedSchema, type SchemaOutput } from './schema-nodes.js';

/** Commands without inputs accept no body or an empty JSON object. */
export const emptyCommandRequestSchema = namedSchema(
  'EmptyCommandRequest',
  z.strictObject({}).nullable(),
);
export type EmptyCommandRequest = SchemaOutput<typeof emptyCommandRequestSchema>;

const fields = z.record(z.string(), z.unknown());

/** Envelope for the generated OpenAPI document. Each route owns its inner schemas. */
export const openApiDocumentSchema = namedSchema(
  'OpenApiDocument',
  z.object({
    openapi: z.literal('3.1.0'),
    info: z.object({
      title: z.string(),
      version: z.string(),
      'x-interface-version': z.literal('1'),
    }),
    paths: z.record(z.string(), fields),
    components: z.object({ schemas: z.record(z.string(), fields), securitySchemes: fields }),
  }),
);

export * from './resources/wallet-schemas.js';
export * from './resources/quote-operation-schemas.js';
export * from './resources/transfer-schemas.js';
export * from './resources/event-schemas.js';
