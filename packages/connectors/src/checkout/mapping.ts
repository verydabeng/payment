import {
  declineKind,
  type DeclineReason,
  type Outcome,
  type PaymentStatus,
  type ProviderSnapshot,
} from '@payment/core';
import { moneyFromProvider } from '@payment/connector-kit';
import type { Payment, PaymentStatus as CkoStatus } from './schemas.ts';

/**
 * Checkout.com response codes: 10xxx approved, 20xxx soft decline, 30xxx hard decline, 4xxxx risk block.
 * In 20xxx/30xxx the last two digits follow ISO 8583 (20051 = "51 insufficient funds").
 */
const ISO_SUFFIX: Readonly<Record<string, DeclineReason>> = {
  '05': 'do_not_honor',
  '51': 'insufficient_funds',
  '54': 'expired_card',
  '57': 'card_not_supported',
  '59': 'fraud_suspected',
  '61': 'limit_exceeded',
  '82': 'incorrect_cvc',
  '91': 'issuer_unavailable',
  '04': 'fraud_suspected',
  '41': 'fraud_suspected',
  '43': 'fraud_suspected',
};

export function declined(code: string | null | undefined): Outcome<never> {
  const c = code ?? '';
  const risk = c.startsWith('4');
  const reason: DeclineReason = risk ? 'fraud_suspected' : (ISO_SUFFIX[c.slice(-2)] ?? 'generic');
  const kind = risk || c.startsWith('3') ? 'hard' : declineKind(reason);
  return { kind: 'declined', reason, declineKind: kind, providerCode: code ?? null };
}

const STATUS: Readonly<Record<CkoStatus, PaymentStatus>> = {
  Pending: 'created',
  Authorized: 'authorized',
  'Card Verified': 'authorized',
  Declined: 'declined',
  Captured: 'captured',
  'Partially Captured': 'partially_captured',
  Voided: 'voided',
  Canceled: 'voided',
  Expired: 'expired',
  // Refunds are tracked separately; the payment itself stays captured.
  Refunded: 'captured',
  'Partially Refunded': 'captured',
  Paid: 'captured',
};

export function snapshot(p: Payment): ProviderSnapshot | null {
  const status = STATUS[p.status];
  const redirect = p._links?.redirect?.href ?? null;
  const base = { providerRef: p.id, refunded: null, version: null };
  const action =
    p.status === 'Pending' && redirect !== null ? { type: 'redirect' as const, redirectUrl: redirect } : null;
  if (p.amount === undefined || p.amount === null || !p.currency) {
    return { ...base, status: action ? 'requires_action' : status, authorized: null, captured: null, action };
  }
  const authorizedMinor = p.balances?.total_authorized ?? p.amount;
  const capturedMinor = p.balances?.total_captured ?? (status === 'captured' ? p.amount : 0);
  const authorized = moneyFromProvider(authorizedMinor, p.currency);
  const captured = moneyFromProvider(capturedMinor, p.currency);
  if (!authorized.ok || !captured.ok) return null;
  const isAuth = status !== 'declined' && status !== 'created';
  return {
    ...base,
    status: action ? 'requires_action' : status,
    authorized: isAuth ? authorized.value : null,
    captured: capturedMinor > 0 ? captured.value : null,
    action,
  };
}
