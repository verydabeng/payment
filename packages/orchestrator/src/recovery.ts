import { later, type Instant, type PaymentStatus } from '@payment/core';
import type { FollowUp, PaymentRecord, RecoveryPolicy } from './ports.ts';

/**
 * Self-healing policy. Pure: given a record, decide whether something is still unresolved and when the
 * payment must wake itself up. The orchestrator applies `followUpFor` on every write, so "work remains"
 * and "an alarm is due" are always committed together.
 */

/** Statuses that mean "we don't know the final outcome yet". Exhaustive: a new status forces a decision. */
export function isUncertain(status: PaymentStatus): boolean {
  switch (status) {
    case 'created':
    case 'unknown':
    case 'requires_action':
    case 'capture_pending':
    case 'void_pending':
      return true;
    case 'authorized':
    case 'partially_captured':
    case 'captured':
    case 'voided':
    case 'expired':
    case 'declined':
    case 'failed':
      return false;
  }
}

/** Anything a crash or a lost response could have left half-done. */
export function needsReconcile(rec: PaymentRecord): boolean {
  return (
    isUncertain(rec.payment.status) ||
    Object.values(rec.operations).some((op) => !op.done) ||
    rec.payment.refunds.some((r) => r.status === 'pending')
  );
}

/** Exponential backoff with jitter in [50%, 100%] of the step, so payments that failed together don't retry together. */
export function backoffMs(policy: RecoveryPolicy, attempts: number, jitter: number): number {
  if (!(jitter >= 0 && jitter < 1))
    throw new RangeError(`jitter ${String(jitter)} is outside [0, 1): check the Random port`);
  const step = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.min(attempts, 30));
  return Math.round(step * (0.5 + jitter / 2));
}

/**
 * The follow-up a record needs after a write. An existing follow-up for the same reason is kept as is,
 * so ordinary writes never reset backoff; only a scheduled wake-up advances it (see `afterWake`).
 */
export function followUpFor(
  rec: PaymentRecord,
  now: Instant,
  policy: RecoveryPolicy,
  authorizationWindowMs: number | null,
  jitter: number,
): FollowUp | null {
  const prev = rec.followUp;
  if (needsReconcile(rec)) {
    return prev?.reason === 'uncertain'
      ? prev
      : { reason: 'uncertain', at: later(now, backoffMs(policy, 0, jitter)), attempts: 0 };
  }
  if (rec.payment.status === 'authorized' && authorizationWindowMs !== null) {
    return prev?.reason === 'auth_expiry'
      ? prev
      : { reason: 'auth_expiry', at: later(rec.payment.createdAt, authorizationWindowMs), attempts: 0 };
  }
  return null;
}

/**
 * After a scheduled wake-up that left the same follow-up due: push it out and, past the threshold,
 * flag the payment for review. Retrying continues (slowly); review only asks a person to look.
 */
export function afterWake(
  rec: PaymentRecord,
  due: FollowUp,
  now: Instant,
  policy: RecoveryPolicy,
  jitter: number,
): PaymentRecord {
  const current = rec.followUp;
  if (current?.reason !== due.reason || current.at > now) return rec; // resolved, or already rescheduled
  const attempts = current.attempts + 1;
  const delay = current.reason === 'uncertain' ? backoffMs(policy, attempts, jitter) : policy.maxDelayMs;
  const reason =
    current.reason === 'uncertain'
      ? `unresolved after ${String(attempts)} reconciliation attempts`
      : 'authorization outlived its window and the provider still reports it open';
  return {
    ...rec,
    followUp: { ...current, at: later(now, delay), attempts },
    review: rec.review ?? (attempts >= policy.reviewAfterAttempts ? { since: now, reason } : null),
  };
}
