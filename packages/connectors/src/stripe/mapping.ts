import {
  declineKind,
  type DeclineReason,
  type Outcome,
  type PaymentStatus,
  type ProviderSnapshot,
  type RefundSnapshot,
} from '@payment/core';
import { moneyFromProvider, unparseable } from '@payment/connector-kit';
import type { PaymentIntent, Refund } from './schemas.ts';

/** Stripe decline_code / code -> canonical reason (docs/providers/stripe.md §7). */
const DECLINES: Readonly<Record<string, DeclineReason>> = {
  insufficient_funds: 'insufficient_funds',
  expired_card: 'expired_card',
  incorrect_cvc: 'incorrect_cvc',
  invalid_cvc: 'incorrect_cvc',
  incorrect_zip: 'incorrect_address',
  fraudulent: 'fraud_suspected',
  stolen_card: 'fraud_suspected',
  lost_card: 'fraud_suspected',
  pickup_card: 'fraud_suspected',
  card_not_supported: 'card_not_supported',
  card_velocity_exceeded: 'limit_exceeded',
  withdrawal_count_limit_exceeded: 'limit_exceeded',
  authentication_required: 'authentication_required',
  issuer_not_available: 'issuer_unavailable',
  processing_error: 'issuer_unavailable',
  do_not_honor: 'do_not_honor',
  generic_decline: 'generic',
  card_declined: 'generic',
};

export function declined(
  declineCode: string | null | undefined,
  code: string | null | undefined,
): Outcome<never> {
  const reason = DECLINES[declineCode ?? ''] ?? DECLINES[code ?? ''] ?? 'generic';
  return {
    kind: 'declined',
    reason,
    declineKind: declineKind(reason),
    providerCode: declineCode ?? code ?? null,
  };
}

const STATUS: Readonly<Record<PaymentIntent['status'], PaymentStatus>> = {
  requires_payment_method: 'declined',
  requires_confirmation: 'created',
  requires_action: 'requires_action',
  processing: 'created',
  requires_capture: 'authorized',
  canceled: 'voided',
  succeeded: 'captured',
};

export function snapshot(pi: PaymentIntent): ProviderSnapshot | null {
  const authorizedMinor =
    pi.status === 'succeeded' ? pi.amount_received : Math.max(pi.amount_capturable, pi.amount_received);
  const authorized = moneyFromProvider(authorizedMinor, pi.currency);
  const captured = moneyFromProvider(pi.amount_received, pi.currency);
  if (!authorized.ok || !captured.ok) return null;
  const redirect = pi.next_action?.redirect_to_url?.url ?? null;
  return {
    providerRef: pi.id,
    status: STATUS[pi.status],
    authorized: authorizedMinor > 0 ? authorized.value : null,
    captured: pi.amount_received > 0 ? captured.value : null,
    refunded: null,
    version: null,
    action:
      pi.status === 'requires_action'
        ? { type: redirect ? 'redirect' : 'sdk_challenge', redirectUrl: redirect }
        : null,
  };
}

/** PaymentIntent -> Outcome. A decline is a PI back in requires_payment_method with last_payment_error. */
export function outcomeOf(pi: PaymentIntent): Outcome<ProviderSnapshot> {
  const snap = snapshot(pi);
  if (snap === null) return unparseable('amount or currency');
  switch (pi.status) {
    case 'requires_payment_method':
      return declined(pi.last_payment_error?.decline_code, pi.last_payment_error?.code);
    case 'requires_action':
      return {
        kind: 'action_required',
        value: snap,
        action: snap.action ?? { type: 'sdk_challenge', redirectUrl: null },
      };
    case 'processing':
    case 'requires_confirmation':
      return { kind: 'pending', value: snap };
    case 'requires_capture':
    case 'succeeded':
    case 'canceled':
      return { kind: 'success', value: snap };
  }
}

const REFUND_STATUS: Readonly<Record<NonNullable<Refund['status']>, RefundSnapshot['status']>> = {
  pending: 'pending',
  requires_action: 'pending',
  succeeded: 'succeeded',
  failed: 'failed',
  canceled: 'failed',
};

export function refundOutcome(r: Refund): Outcome<RefundSnapshot> {
  const amount = moneyFromProvider(r.amount, r.currency);
  if (!amount.ok) return unparseable(amount.error);
  const value: RefundSnapshot = {
    providerRefundRef: r.id,
    providerPaymentRef: r.payment_intent ?? '',
    status: REFUND_STATUS[r.status ?? 'pending'],
    refundAmount: amount.value,
  };
  return value.status === 'pending' ? { kind: 'pending', value } : { kind: 'success', value };
}
