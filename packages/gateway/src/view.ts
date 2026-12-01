import { DECLINE_REASONS, iso20022, minorUnitExponent, type Money, type Payment } from '@payment/core';

/** Major-unit decimal string ("10.50"). JSON numbers are never used for money on the wire. */
export function majorString(m: Money): string {
  const exp = minorUnitExponent(m.currency);
  const digits = m.minor.toString().padStart(exp + 1, '0');
  return exp === 0 ? digits : `${digits.slice(0, -exp)}.${digits.slice(-exp)}`;
}

const amount = (m: Money): { value: string; currency: string } => ({
  value: majorString(m),
  currency: m.currency,
});

/** Public API representation. Stable field names; ISO codes alongside our own. */
export function paymentView(p: Payment): Record<string, unknown> {
  return {
    id: p.id,
    object: 'payment',
    status: p.status,
    iso20022_status: iso20022(p.status),
    reference: p.merchantReference,
    capture_method: p.captureMode,
    amount: amount(p.amount),
    authorized: amount(p.authorized),
    captured: amount(p.captured),
    refunds: p.refunds.map((r) => ({ id: r.id, status: r.status, amount: amount(r.refundAmount) })),
    provider: p.provider,
    provider_reference: p.providerRef,
    decline:
      p.declineReason === null
        ? null
        : { reason: p.declineReason, iso8583: DECLINE_REASONS[p.declineReason].iso8583 },
    next_action: p.action === null ? null : { type: p.action.type, redirect_url: p.action.redirectUrl },
    created_at: new Date(p.createdAt).toISOString(),
    updated_at: new Date(p.updatedAt).toISOString(),
  };
}
