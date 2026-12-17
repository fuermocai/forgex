/**
 * Zod -> JSON Schema for OpenAI-compatible tool definitions.
 *
 * Zod 4's built-in converter understands the public schema contract and keeps
 * input-side defaults optional, so tool arguments can omit values that the
 * runtime fills while parsing.
 */
import { z, type ZodType } from 'zod';

/** Generate a tool parameter object without the optional top-level dialect marker. */
export function zodToJsonSchema(schema: ZodType): Record<string, unknown> {
  try {
    const converted = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
    if (!converted || typeof converted !== 'object' || Array.isArray(converted)) return {};
    const { $schema: _schema, ...parameters } = converted;
    return parameters;
  } catch {
    // Unsupported schemas should not prevent a tool from registering. Runtime
    // argument validation still runs against the original Zod schema.
    return {};
  }
}
