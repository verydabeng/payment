import { err, ok, type Result } from '@payment/core';
import type { z } from 'zod';

/** The boundary: the only place raw provider/agent text becomes typed data (lint-enforced). */
export function parseJson<S extends z.ZodType>(text: string, schema: S): Result<z.infer<S>, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err('body is not JSON');
  }
  const parsed = schema.safeParse(raw);
  return parsed.success
    ? ok(parsed.data)
    : err(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
}

export function header(headers: Readonly<Record<string, string>>, name: string): string | null {
  return headers[name.toLowerCase()] ?? null;
}
