import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  allowsFailover,
  allowsRetry,
  applySnapshot,
  captureDeclined,
  DECLINE_REASONS,
  LIFECYCLE,
  markAuthorized,
  markCapturePending,
  markDeclined,
  markUnknown,
  parseProviderId,
  pinProvider,
  planCapture,
  planRefund,
  planVoid,
  recordCapture,
  refundable,
  upsertRefund,
  type Payment,
  type PaymentStatus,
  type ProviderSnapshot,
} from '@payment/core';
import { CAPS, errorOf, newPayment, NOW, refundId, SQUARE_LIKE, STRIPE, unwrap, usd } from './helpers.ts';

const authorized = (): Payment =>
  unwrap(markAuthorized(unwrap(pinProvider(newPayment(), STRIPE, NOW)), 'pi_1', NOW));
const captured = (): Payment => unwrap(recordCapture(authorized(), usd(1000n), NOW));
const snap = (status: PaymentStatus, extra: Partial<ProviderSnapshot> = {}): ProviderSnapshot => ({
  providerRef: 'pi_1',
  status,
  authorized: null,
  captured: null,
  refunded: null,
  version: null,
  action: null,
  ...extra,
});

describe('payment aggregate', () => {
  it('authorises then fully captures', () => {
    const p = authorized();
    const amount = unwrap(planCapture(p, null, CAPS));
    const after = unwrap(recordCapture(p, amount, NOW));
    expect(after.status).toBe('captured');
    expect(after.captured.minor).toBe(1000n);
  });

  it('partial capture then remainder', () => {
    const p = unwrap(recordCapture(authorized(), usd(400n), NOW));
    expect(p.status).toBe('partially_captured');
    const rest = unwrap(planCapture(p, null, CAPS));
    expect(rest.minor).toBe(600n);
    expect(unwrap(recordCapture(p, rest, NOW)).status).toBe('captured');
  });

  it('refuses capture beyond authorised', () => {
    expect(errorOf(planCapture(authorized(), usd(1001n), CAPS)).kind).toBe('exceeds_available');
  });

  it('refuses partial capture when the provider lacks the capability', () => {
    expect(errorOf(planCapture(authorized(), usd(500n), SQUARE_LIKE))).toMatchObject({
      kind: 'capability_missing',
      capability: 'partialCapture',
    });
    expect(unwrap(planCapture(authorized(), usd(1000n), SQUARE_LIKE)).minor).toBe(1000n);
  });

  it('async capture declined rolls back to authorised', () => {
    const pending = unwrap(markCapturePending(authorized(), NOW));
    expect(unwrap(captureDeclined(pending, NOW)).status).toBe('authorized');
  });

  it('declined payment cannot be captured or re-authorised', () => {
    const declined = unwrap(markDeclined(newPayment(), 'insufficient_funds', NOW));
    expect(DECLINE_REASONS[declined.declineReason ?? 'generic'].iso8583).toBe('51');
    expect(errorOf(planCapture(declined, null, CAPS)).kind).toBe('invalid_operation');
    expect(errorOf(markAuthorized(declined, 'pi_1', NOW)).kind).toBe('illegal_transition');
  });

  it('voids only when authorised', () => {
    expect(planVoid(authorized()).ok).toBe(true);
    expect(errorOf(planVoid(captured())).kind).toBe('invalid_operation');
  });

  it('pins to one provider and refuses re-pinning elsewhere', () => {
    const p = unwrap(pinProvider(newPayment(), STRIPE, NOW));
    expect(unwrap(pinProvider(p, STRIPE, NOW)).provider).toBe(STRIPE);
    expect(errorOf(pinProvider(p, unwrap(parseProviderId('square')), NOW))).toEqual({
      kind: 'already_pinned',
      provider: STRIPE,
    });
  });

  it('counts pending refunds against the refundable balance; failed refunds free it', () => {
    const p = captured();
    const r1 = {
      id: refundId('re_1'),
      refundAmount: usd(700n),
      status: 'pending' as const,
      providerRefundRef: null,
      createdAt: NOW,
    };
    const withR1 = unwrap(upsertRefund(p, r1, NOW));
    expect(unwrap(refundable(withR1)).minor).toBe(300n);
    expect(errorOf(planRefund(withR1, usd(301n), CAPS)).kind).toBe('exceeds_available');
    expect(unwrap(refundable(unwrap(upsertRefund(withR1, { ...r1, status: 'failed' }, NOW)))).minor).toBe(
      1000n,
    );
  });

  it('single-refund providers reject a second refund', () => {
    const p = unwrap(
      upsertRefund(
        captured(),
        {
          id: refundId('re_1'),
          refundAmount: usd(100n),
          status: 'succeeded',
          providerRefundRef: null,
          createdAt: NOW,
        },
        NOW,
      ),
    );
    expect(unwrap(planRefund(p, usd(100n), CAPS)).minor).toBe(100n);
    expect(errorOf(planRefund(p, usd(100n), SQUARE_LIKE)).kind).toBe('capability_missing');
  });
});

describe('webhooks and reconciliation', () => {
  it('ignores an out-of-order webhook after capture', () => {
    expect(applySnapshot(captured(), snap('authorized'), NOW).kind).toBe('ignored');
  });

  it('treats a duplicate as a no-op and applies a newer state', () => {
    const p = authorized();
    expect(applySnapshot(p, snap('authorized'), NOW).kind).toBe('ignored');
    const r = applySnapshot(p, snap('captured', { captured: usd(1000n) }), NOW);
    expect(r.kind === 'applied' && r.payment.status).toBe('captured');
  });

  it('ignores stale provider versions', () => {
    const p: Payment = { ...authorized(), providerVersion: 5 };
    expect(applySnapshot(p, snap('captured', { version: 4 }), NOW).kind).toBe('ignored');
  });

  it('resolves an ambiguous create through reconciliation', () => {
    const unknown = unwrap(markUnknown(newPayment(), NOW));
    const r = applySnapshot(unknown, { ...snap('authorized'), providerRef: 'pi_9' }, NOW);
    expect(r.kind === 'applied' && r.payment.providerRef).toBe('pi_9');
  });

  it('delivery order never matters: any permutation converges and never moves backwards (property)', () => {
    const forwardPath: PaymentStatus[] = ['authorized', 'partially_captured', 'captured'];
    fc.assert(
      fc.property(fc.shuffledSubarray(forwardPath, { minLength: 1 }), fc.boolean(), (events, duplicate) => {
        let p = unwrap(pinProvider(newPayment(), STRIPE, NOW));
        const deliveries = duplicate ? [...events, ...events] : events;
        let maxRank = LIFECYCLE[p.status].rank;
        for (const status of deliveries) {
          const captured =
            status === 'captured' ? usd(1000n) : status === 'partially_captured' ? usd(400n) : null;
          const r = applySnapshot(p, snap(status, { authorized: usd(1000n), captured }), NOW);
          if (r.kind === 'applied') p = r.payment;
          expect(LIFECYCLE[p.status].rank).toBeGreaterThanOrEqual(maxRank);
          maxRank = LIFECYCLE[p.status].rank;
        }
        const highest = events.reduce((a, b) => (LIFECYCLE[b].rank > LIFECYCLE[a].rank ? b : a));
        expect(LIFECYCLE[p.status].rank).toBe(LIFECYCLE[highest].rank);
      }),
    );
  });
});

describe('retry and failover rules', () => {
  it('fails over only on definitely-not-executed outcomes', () => {
    expect(allowsFailover({ kind: 'retryable', rateLimited: true, retryAfterMs: null, message: '' })).toBe(
      true,
    );
    expect(
      allowsFailover({ kind: 'rejected', type: 'authentication', providerCode: null, message: '' }),
    ).toBe(true);
    expect(allowsFailover({ kind: 'ambiguous', message: 'timeout' })).toBe(false);
    expect(
      allowsFailover({ kind: 'declined', reason: 'generic', declineKind: 'soft', providerCode: null }),
    ).toBe(false);
    expect(
      allowsFailover({ kind: 'rejected', type: 'invalid_request', providerCode: null, message: '' }),
    ).toBe(false);
  });

  it('retries the same attempt on retryable and ambiguous only', () => {
    expect(allowsRetry({ kind: 'ambiguous', message: '' })).toBe(true);
    expect(
      allowsRetry({ kind: 'declined', reason: 'generic', declineKind: 'hard', providerCode: null }),
    ).toBe(false);
  });
});
