import { z, type ZodError, type ZodType, type ZodTypeDef } from 'zod';
import { ValidationError } from './errors';

export { z };

export function formatZodIssues(error: ZodError): Array<{ path: string; message: string }> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.') || '(root)',
    message: issue.message,
  }));
}

/** Parse `data` with `schema`; throws `ValidationError` (400) with flattened issues on failure. */
export function parseOrThrow<T>(
  schema: ZodType<T, ZodTypeDef, unknown>,
  data: unknown,
  context = 'Invalid input',
): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = formatZodIssues(result.error);
    const summary = issues.map((i) => `${i.path}: ${i.message}`).join('; ');
    throw new ValidationError(`${context}: ${summary}`, issues);
  }
  return result.data;
}

/** Non-empty identifier string. */
export const zId = z.string().trim().min(1, 'id is required');

/** ISO-8601 datetime string (offset allowed). */
export const zIsoDate = z.string().datetime({ offset: true });

/** Coerces query-string numbers, e.g. `?limit=20`. */
export const zLimit = (defaultValue = 50, max = 500) =>
  z.coerce.number().int().min(1).max(max).default(defaultValue);

/** Coerces 'true'/'false'/'1'/'0' strings (env vars, query strings) into booleans. */
export const zBooleanish = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['true', '1', 'yes', 'on'].includes(v.trim().toLowerCase())));
