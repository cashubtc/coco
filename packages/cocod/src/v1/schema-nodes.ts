import { z } from 'zod';

/** One wire schema supplies runtime validation, the inferred document type and OpenAPI. */
export interface RuntimeSchema<T> {
  readonly name: string;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  parse(value: unknown): T;
}

export type SchemaOutput<S extends RuntimeSchema<unknown>> = ReturnType<S['parse']>;

/**
 * Use strict objects for requests. Ordinary response objects project only declared fields,
 * so servers cannot leak extra fields and older clients accept additive ones.
 */
export function namedSchema<T>(name: string, schema: z.ZodType<T>): RuntimeSchema<T> {
  const { $schema, ...jsonSchema } = z.toJSONSchema(schema, { io: 'input' });
  return { name, jsonSchema, parse: (value) => schema.parse(value) };
}

export const timestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value)
  .meta({ format: 'date-time' });
export const identifier = z.string().min(1).max(512);
export const unit = z.string().min(1).max(32);
export const sensitiveString = z.string().min(1).meta({ 'x-sensitive': true });

/** Cashu amounts are lossless decimal strings in the unsigned 64-bit range. */
export const amount = z
  .string()
  .max(20)
  .regex(/^(0|[1-9][0-9]*)$/)
  .refine((value) => value.length < 20 || value <= '18446744073709551615');
export const positiveAmount = amount.regex(/^[1-9][0-9]*$/);

export const mintUrl = z
  .string()
  .max(2048)
  .regex(/^https?:\/\//)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password;
  })
  .meta({ format: 'uri' });

export function page<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    offset: z.int().nonnegative(),
    limit: z.int().positive(),
  });
}

export type PageDocument<T> = z.output<ReturnType<typeof page<z.ZodType<T>>>>;
