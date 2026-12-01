import type { DeclineReason } from './decline.ts';
import type { Instant, PaymentId, ProviderId, RefundId, TenantId } from './ids.ts';
import { add, compare, isZero, subtract, zero, type Money, type MoneyError } from './money.ts';
import type { CustomerAction, ProviderCapabilities, ProviderSnapshot, RefundStatus } from './provider.ts';
import { err, ok, type Result } from './result.ts';
import { acceptsSnapshot, canTransition, isCaptured, type PaymentStatus } from './status.ts';

export type CaptureMode = 'manual' | 'automatic';

export interface Refund {
  readonly id: RefundId;
  readonly refundAmount: Money;
  readonly status: RefundStatus;
  readonly providerRefundRef: string | null;
  readonly createdAt: Instant;
}

/**
 * Payment aggregate. Immutable; every operation returns a new value or a typed error.
 * Invariants: captured <= authorized; refunds (pending + succeeded) <= captured; status changes only
 * along LIFECYCLE; once an attempt may have reached a provider the payment is pinned to it.
 */
export interface Payment {
  readonly id: PaymentId;
  readonly tenantId: TenantId;
  readonly merchantReference: string;
  readonly amount: Money;
  readonly captureMode: CaptureMode;
  readonly status: PaymentStatus;
  readonly provider: ProviderId | null;
  readonly providerRef: string | null;
  readonly authorized: Money;
  readonly captured: Money;
  readonly refunds: readonly Refund[];
  readonly declineReason: DeclineReason | null;
  readonly action: CustomerAction | null;
  readonly providerVersion: number | null;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
}

export type PaymentError =
  | { readonly kind: 'illegal_transition'; readonly from: PaymentStatus; readonly to: PaymentStatus }
  | { readonly kind: 'invalid_operation'; readonly operation: string; readonly status: PaymentStatus }
  | { readonly kind: 'invalid_reference'; readonly reason: string }
  | { readonly kind: 'zero_amount'; readonly operation: string }
  | {
      readonly kind: 'exceeds_available';
      readonly operation: string;
      readonly requested: Money;
      readonly available: Money;
    }
  | {
      readonly kind: 'capability_missing';
      readonly capability: keyof ProviderCapabilities;
      readonly provider: ProviderId | null;
    }
  | { readonly kind: 'already_pinned'; readonly provider: ProviderId }
  | { readonly kind: 'money'; readonly error: MoneyError };

type PaymentResult = Result<Payment, PaymentError>;

const moneyErr = (error: MoneyError): Result<never, PaymentError> => err({ kind: 'money', error });

export interface NewPayment {
  readonly id: PaymentId;
  readonly tenantId: TenantId;
  readonly merchantReference: string;
  readonly amount: Money;
  readonly captureMode: CaptureMode;
  readonly now: Instant;
}

export function createPayment(input: NewPayment): PaymentResult {
  const ref = input.merchantReference.trim();
  if (ref.length === 0 || ref.length > 64)
    return err({ kind: 'invalid_reference', reason: 'must be 1-64 characters' });
  if (isZero(input.amount)) return err({ kind: 'zero_amount', operation: 'create' });
  const none = zero(input.amount.currency);
  return ok({
    id: input.id,
    tenantId: input.tenantId,
    merchantReference: ref,
    amount: input.amount,
    captureMode: input.captureMode,
    status: 'created',
    provider: null,
    providerRef: null,
    authorized: none,
    captured: none,
    refunds: [],
    declineReason: null,
    action: null,
    providerVersion: null,
    createdAt: input.now,
    updatedAt: input.now,
  });
}

function moveTo(p: Payment, to: PaymentStatus, now: Instant, patch: Partial<Payment> = {}): PaymentResult {
  if (!canTransition(p.status, to)) return err({ kind: 'illegal_transition', from: p.status, to });
  return ok({ ...p, ...patch, status: to, updatedAt: now });
}

/** Pin to a provider before the first call that could reach it. Re-pinning to a different provider is refused. */
export function pinProvider(p: Payment, provider: ProviderId, now: Instant): PaymentResult {
  if (p.provider !== null && p.provider !== provider)
    return err({ kind: 'already_pinned', provider: p.provider });
  return ok({ ...p, provider, updatedAt: now });
}

/** Clear the pin: only legal while nothing can have reached the provider (failover on a definitely-not-executed outcome). */
export function unpinProvider(p: Payment, now: Instant): PaymentResult {
  if (p.status !== 'created') return err({ kind: 'invalid_operation', operation: 'unpin', status: p.status });
  return ok({ ...p, provider: null, updatedAt: now });
}

// ---- authorisation outcomes ---------------------------------------------------------------------

export const markAuthorized = (p: Payment, providerRef: string, now: Instant): PaymentResult =>
  moveTo(p, 'authorized', now, { providerRef, authorized: p.amount, action: null });

export const markCapturedOnAuth = (p: Payment, providerRef: string, now: Instant): PaymentResult =>
  moveTo(p, 'captured', now, { providerRef, authorized: p.amount, captured: p.amount, action: null });

export const markRequiresAction = (
  p: Payment,
  providerRef: string,
  action: CustomerAction,
  now: Instant,
): PaymentResult => moveTo(p, 'requires_action', now, { providerRef, action });

export const markDeclined = (p: Payment, reason: DeclineReason, now: Instant): PaymentResult =>
  moveTo(p, 'declined', now, { declineReason: reason, action: null });

export const markFailed = (p: Payment, now: Instant): PaymentResult => moveTo(p, 'failed', now);

/** Outcome unknown (timeout / 5xx after send). Only reconciliation resolves it. */
export const markUnknown = (p: Payment, now: Instant, providerRef: string | null = null): PaymentResult =>
  moveTo(p, 'unknown', now, { providerRef: providerRef ?? p.providerRef });

// ---- capture --------------------------------------------------------------------------------------

/** Validate a capture request; returns the amount to capture. `requested = null` captures the remainder. */
export function planCapture(
  p: Payment,
  requested: Money | null,
  caps: ProviderCapabilities,
): Result<Money, PaymentError> {
  if (p.status !== 'authorized' && p.status !== 'partially_captured') {
    return err({ kind: 'invalid_operation', operation: 'capture', status: p.status });
  }
  const remaining = subtract(p.authorized, p.captured);
  if (!remaining.ok) return moneyErr(remaining.error);
  const amount = requested ?? remaining.value;
  if (amount.currency !== p.amount.currency) {
    return moneyErr({ kind: 'currency_mismatch', left: p.amount.currency, right: amount.currency });
  }
  if (isZero(amount)) return err({ kind: 'zero_amount', operation: 'capture' });
  if (compare(amount, remaining.value) > 0) {
    return err({
      kind: 'exceeds_available',
      operation: 'capture',
      requested: amount,
      available: remaining.value,
    });
  }
  const partial = compare(amount, remaining.value) < 0 || !isZero(p.captured);
  if (partial && !caps.partialCapture)
    return err({ kind: 'capability_missing', capability: 'partialCapture', provider: p.provider });
  return ok(amount);
}

export const markCapturePending = (p: Payment, now: Instant): PaymentResult =>
  moveTo(p, 'capture_pending', now);

export function recordCapture(p: Payment, captureAmount: Money, now: Instant): PaymentResult {
  const total = add(p.captured, captureAmount);
  if (!total.ok) return moneyErr(total.error);
  if (compare(total.value, p.authorized) > 0) {
    return err({
      kind: 'exceeds_available',
      operation: 'capture',
      requested: captureAmount,
      available: p.authorized,
    });
  }
  const next: PaymentStatus = compare(total.value, p.authorized) === 0 ? 'captured' : 'partially_captured';
  return moveTo(p, next, now, { captured: total.value });
}

/** Async capture declined: back to where it was (command-only rollback edge). */
export const captureDeclined = (p: Payment, now: Instant): PaymentResult =>
  moveTo(p, isZero(p.captured) ? 'authorized' : 'partially_captured', now);

// ---- void -----------------------------------------------------------------------------------------

export function planVoid(p: Payment): Result<null, PaymentError> {
  return p.status === 'authorized'
    ? ok(null)
    : err({ kind: 'invalid_operation', operation: 'void', status: p.status });
}
export const markVoidPending = (p: Payment, now: Instant): PaymentResult => moveTo(p, 'void_pending', now);
export const markVoided = (p: Payment, now: Instant): PaymentResult =>
  moveTo(p, 'voided', now, { action: null });
export const voidDeclined = (p: Payment, now: Instant): PaymentResult => moveTo(p, 'authorized', now);

// ---- refunds --------------------------------------------------------------------------------------

/** Pending and succeeded refunds both count, so concurrent refunds can't over-refund. */
export function refundedTotal(p: Payment): Result<Money, MoneyError> {
  let total: Money = zero(p.amount.currency);
  for (const r of p.refunds) {
    if (r.status === 'failed') continue;
    const next = add(total, r.refundAmount);
    if (!next.ok) return next;
    total = next.value;
  }
  return ok(total);
}

export function refundable(p: Payment): Result<Money, MoneyError> {
  const refunded = refundedTotal(p);
  return refunded.ok ? subtract(p.captured, refunded.value) : refunded;
}

export function planRefund(
  p: Payment,
  requested: Money | null,
  caps: ProviderCapabilities,
): Result<Money, PaymentError> {
  if (!isCaptured(p.status)) return err({ kind: 'invalid_operation', operation: 'refund', status: p.status });
  const available = refundable(p);
  if (!available.ok) return moneyErr(available.error);
  const amount = requested ?? available.value;
  if (amount.currency !== p.amount.currency) {
    return moneyErr({ kind: 'currency_mismatch', left: p.amount.currency, right: amount.currency });
  }
  if (isZero(amount)) return err({ kind: 'zero_amount', operation: 'refund' });
  if (compare(amount, available.value) > 0) {
    return err({
      kind: 'exceeds_available',
      operation: 'refund',
      requested: amount,
      available: available.value,
    });
  }
  const hasRefund = p.refunds.some((r) => r.status !== 'failed');
  if (hasRefund && !caps.multiplePartialRefunds) {
    return err({ kind: 'capability_missing', capability: 'multiplePartialRefunds', provider: p.provider });
  }
  return ok(amount);
}

/** Insert or replace a refund by id. Rejects a change that would push refunds above the captured amount. */
export function upsertRefund(p: Payment, refund: Refund, now: Instant): PaymentResult {
  const next: Payment = {
    ...p,
    refunds: [...p.refunds.filter((r) => r.id !== refund.id), refund],
    updatedAt: now,
  };
  const total = refundedTotal(next);
  if (!total.ok) return moneyErr(total.error);
  if (compare(total.value, p.captured) > 0) {
    return err({
      kind: 'exceeds_available',
      operation: 'refund',
      requested: refund.refundAmount,
      available: p.captured,
    });
  }
  return ok(next);
}

// ---- asynchronous reconciliation -----------------------------------------------------------------

export type SnapshotResult =
  | { readonly kind: 'applied'; readonly payment: Payment }
  | { readonly kind: 'ignored'; readonly reason: string };

const maxMoney = (a: Money, b: Money | null): Money =>
  b !== null && b.currency === a.currency && compare(b, a) > 0 ? b : a;

/**
 * Apply a provider snapshot (webhook or poll). Duplicates, stale versions and out-of-order events are
 * ignored, so delivery order never matters: the payment only moves forward.
 */
export function applySnapshot(p: Payment, s: ProviderSnapshot, now: Instant): SnapshotResult {
  if (p.providerRef !== null && s.providerRef !== p.providerRef)
    return { kind: 'ignored', reason: 'different providerRef' };
  if (p.providerVersion !== null && s.version !== null && s.version <= p.providerVersion) {
    return { kind: 'ignored', reason: `stale version ${String(s.version)} <= ${String(p.providerVersion)}` };
  }
  const sameStatus = s.status === p.status;
  if (!sameStatus && !acceptsSnapshot(p.status, s.status)) {
    return { kind: 'ignored', reason: `out of order ${p.status} -> ${s.status}` };
  }
  const authorized = maxMoney(p.authorized, s.authorized);
  const captured = maxMoney(p.captured, s.captured);
  if (sameStatus && authorized === p.authorized && captured === p.captured)
    return { kind: 'ignored', reason: 'no change' };
  return {
    kind: 'applied',
    payment: {
      ...p,
      status: s.status,
      providerRef: s.providerRef,
      authorized,
      captured,
      action: s.status === 'requires_action' ? (s.action ?? p.action) : null,
      providerVersion: s.version ?? p.providerVersion,
      updatedAt: now,
    },
  };
}
