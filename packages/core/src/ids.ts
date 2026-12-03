import type { Brand } from './brand.ts';
import { err, ok, type Result } from './result.ts';

export type TenantId = Brand<string, 'TenantId'>;
export type PaymentId = Brand<string, 'PaymentId'>;
export type RefundId = Brand<string, 'RefundId'>;
/** One try against one provider. Its value is also the provider idempotency key (fits Square's 45-char limit). */
export type AttemptId = Brand<string, 'AttemptId'>;
/** Open set: a new connector introduces a new id without touching core. */
export type ProviderId = Brand<string, 'ProviderId'>;
/** Epoch milliseconds. Core never reads the clock; callers pass `now`. */
export type Instant = Brand<number, 'Instant'>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROVIDER = /^[a-z][a-z0-9_-]{1,31}$/;

const isId = <B extends string>(s: string): s is Brand<string, B> => ID.test(s);
const isProvider = (s: string): s is ProviderId => PROVIDER.test(s);
const isInstant = (n: number): n is Instant => Number.isSafeInteger(n) && n >= 0;

export interface IdError {
  readonly kind: 'invalid_id';
  readonly type: string;
  readonly input: string;
}

function parseId<B extends string>(type: B, input: string): Result<Brand<string, B>, IdError> {
  return isId<B>(input) ? ok(input) : err({ kind: 'invalid_id', type, input });
}

export const parseTenantId = (s: string): Result<TenantId, IdError> => parseId('TenantId', s);
export const parsePaymentId = (s: string): Result<PaymentId, IdError> => parseId('PaymentId', s);
export const parseRefundId = (s: string): Result<RefundId, IdError> => parseId('RefundId', s);
export const parseAttemptId = (s: string): Result<AttemptId, IdError> => parseId('AttemptId', s);
export const parseProviderId = (s: string): Result<ProviderId, IdError> =>
  isProvider(s) ? ok(s) : err({ kind: 'invalid_id', type: 'ProviderId', input: s });

/** `t` plus a non-negative duration, saturating at the largest safe instant. */
export function later(t: Instant, ms: number): Instant {
  const n = Math.min(t + Math.max(0, Math.round(ms)), Number.MAX_SAFE_INTEGER);
  return isInstant(n) ? n : t;
}

export function instant(epochMillis: number): Result<Instant, IdError> {
  return isInstant(epochMillis)
    ? ok(epochMillis)
    : err({ kind: 'invalid_id', type: 'Instant', input: String(epochMillis) });
}

/** Port: id generation lives outside core (UUIDv7 in the runtime, deterministic fakes in tests). */
export interface IdGenerator {
  paymentId(): PaymentId;
  attemptId(): AttemptId;
  refundId(): RefundId;
}
