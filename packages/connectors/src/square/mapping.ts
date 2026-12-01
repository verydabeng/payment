import {
  declineKind,
  type DeclineReason,
  type Outcome,
  type PaymentStatus,
  type ProviderSnapshot,
  type RefundSnapshot,
} from '@payment/core';
import { moneyFromProvider, unparseable } from '@payment/connector-kit';
import type { Payment, Refund } from './schemas.ts';

/** Square error codes with category PAYMENT_METHOD_ERROR (or 402) -> canonical decline reason. */
const DECLINES: Readonly<Record<string, DeclineReason>> = {
  INSUFFICIENT_FUNDS: 'insufficient_funds',
  CARD_EXPIRED: 'expired_card',
  INVALID_EXPIRATION: 'expired_card',
  CVV_FAILURE: 'incorrect_cvc',
  ADDRESS_VERIFICATION_FAILURE: 'incorrect_address',
  CARD_NOT_SUPPORTED: 'card_not_supported',
  TRANSACTION_LIMIT: 'limit_exceeded',
  CARD_DECLINED_CALL_ISSUER: 'do_not_honor',
  // SCA is done client-side by the Web Payments SDK; the server can only say "retry with verification".
  CARD_DECLINED_VERIFICATION_REQUIRED: 'authentication_required',
  GENERIC_DECLINE: 'generic',
};

export function declined(code: string): Outcome<never> {
  const reason = DECLINES[code] ?? 'generic';
  return { kind: 'declined', reason, declineKind: declineKind(reason), providerCode: code };
}

const STATUS: Readonly<Record<Payment['status'], PaymentStatus>> = {
  PENDING: 'created',
  APPROVED: 'authorized',
  COMPLETED: 'captured',
  CANCELED: 'voided',
  FAILED: 'declined',
};

export function snapshot(p: Payment): ProviderSnapshot | null {
  const status = STATUS[p.status];
  const approved = p.approved_money ?? p.amount_money;
  const authorized = moneyFromProvider(approved.amount, approved.currency);
  if (!authorized.ok) return null;
  const refunded = p.refunded_money
    ? moneyFromProvider(p.refunded_money.amount, p.refunded_money.currency)
    : null;
  if (refunded !== null && !refunded.ok) return null;
  const held = status === 'authorized' || status === 'captured' || status === 'voided';
  return {
    providerRef: p.id,
    status,
    authorized: held ? authorized.value : null,
    // Square captures in full only (docs/providers/square.md §3).
    captured: status === 'captured' ? authorized.value : null,
    refunded: refunded?.value ?? null,
    version: null,
    action: null,
  };
}

export function paymentOutcome(p: Payment): Outcome<ProviderSnapshot> {
  const snap = snapshot(p);
  if (snap === null) return unparseable('amount or currency');
  if (snap.status === 'declined') return declined('GENERIC_DECLINE');
  return snap.status === 'created' ? { kind: 'pending', value: snap } : { kind: 'success', value: snap };
}

const REFUND_STATUS: Readonly<Record<Refund['status'], RefundSnapshot['status']>> = {
  PENDING: 'pending',
  COMPLETED: 'succeeded',
  REJECTED: 'failed',
  FAILED: 'failed',
};

export function refundSnapshot(r: Refund): RefundSnapshot | null {
  const amount = moneyFromProvider(r.amount_money.amount, r.amount_money.currency);
  if (!amount.ok) return null;
  return {
    providerRefundRef: r.id,
    providerPaymentRef: r.payment_id,
    status: REFUND_STATUS[r.status],
    refundAmount: amount.value,
  };
}

export function refundOutcome(r: Refund): Outcome<RefundSnapshot> {
  const value = refundSnapshot(r);
  if (value === null) return unparseable('refund amount');
  return value.status === 'pending' ? { kind: 'pending', value } : { kind: 'success', value };
}
