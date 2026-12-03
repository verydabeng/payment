import {
  createPayment,
  instant,
  money,
  parseCurrency,
  parsePaymentId,
  parseProviderId,
  parseRefundId,
  parseTenantId,
  type Money,
  type Payment,
  type ProviderCapabilities,
  type RefundId,
  type Result,
} from '@payment/core';

/** Test-only: unwrap a Result or fail loudly with the error. */
export function unwrap<T, E>(r: Result<T, E>): T {
  if (!r.ok)
    throw new Error(
      `expected ok, got ${JSON.stringify(r.error, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`,
    );
  return r.value;
}

export function errorOf<T, E>(r: Result<T, E>): E {
  if (r.ok) throw new Error('expected an error result');
  return r.error;
}

export const USD = unwrap(parseCurrency('USD'));
export const EUR = unwrap(parseCurrency('EUR'));
export const usd = (minor: bigint): Money => unwrap(money(minor, USD));
export const NOW = unwrap(instant(1_764_547_200_000));
export const STRIPE = unwrap(parseProviderId('stripe'));
export const refundId = (s: string): RefundId => unwrap(parseRefundId(s));

export const CAPS: ProviderCapabilities = {
  currencies: 'any',
  partialCapture: true,
  multiplePartialRefunds: true,
  asyncPostAuthOperations: false,
  voidByIdempotencyKey: false,
  idempotencyWindowMs: 86_400_000,
  authorizationWindowMs: 604_800_000,
};
export const SQUARE_LIKE: ProviderCapabilities = {
  ...CAPS,
  partialCapture: false,
  multiplePartialRefunds: false,
};

export function newPayment(minor = 1000n): Payment {
  return unwrap(
    createPayment({
      id: unwrap(parsePaymentId('pay_1')),
      tenantId: unwrap(parseTenantId('tenant_1')),
      merchantReference: 'order-1',
      amount: usd(minor),
      captureMode: 'manual',
      now: NOW,
    }),
  );
}
