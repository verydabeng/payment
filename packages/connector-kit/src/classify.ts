import type { Outcome } from '@payment/core';
import type { HttpResponse } from './types.ts';
import { header } from './parse.ts';

/**
 * Fallback classification for responses a connector doesn't recognise. Conservative by design:
 * anything that might have executed is `ambiguous`.
 */
export function classifyUnexpected(
  response: HttpResponse,
  providerCode: string | null = null,
): Outcome<never> {
  const { status } = response;
  const message = `HTTP ${String(status)}`;
  if (status === 429) {
    const retryAfter = Number(header(response.headers, 'retry-after'));
    return {
      kind: 'retryable',
      rateLimited: true,
      retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
      message,
    };
  }
  if (status === 401) return { kind: 'rejected', type: 'authentication', providerCode, message };
  if (status === 403) return { kind: 'rejected', type: 'permission', providerCode, message };
  if (status === 404) return { kind: 'rejected', type: 'not_found', providerCode, message };
  if (status === 409)
    return { kind: 'retryable', rateLimited: false, retryAfterMs: 1000, message: 'idempotency conflict' };
  if (status === 400 || status === 422)
    return { kind: 'rejected', type: 'invalid_request', providerCode, message };
  return { kind: 'ambiguous', message };
}

/** A 2xx body we couldn't parse: the operation may have happened, so it's ambiguous, not a failure. */
export function unparseable(reason: string): Outcome<never> {
  return { kind: 'ambiguous', message: `unparseable provider response: ${reason}` };
}
