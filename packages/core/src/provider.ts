import type { DeclineKind, DeclineReason } from './decline.ts';
import type { CurrencyCode, Money } from './money.ts';
import type { Instant, ProviderId } from './ids.ts';
import type { PaymentStatus } from './status.ts';

/** What a provider can do. Routing and validation read this; nothing branches on a provider id (lint-enforced). */
export interface ProviderCapabilities {
  readonly currencies: ReadonlySet<CurrencyCode> | 'any';
  readonly partialCapture: boolean;
  readonly multiplePartialRefunds: boolean;
  /** Capture/void/refund answer "accepted" and finish via webhook (e.g. Checkout.com). */
  readonly asyncPostAuthOperations: boolean;
  /** Can void knowing only the idempotency key (e.g. Square): resolves ambiguous creates. */
  readonly voidByIdempotencyKey: boolean;
  /**
   * How long the provider honours an idempotency key. Resending after this could execute TWICE, so
   * recovery never resends past it; the payment is flagged for review instead.
   */
  readonly idempotencyWindowMs: number;
  /** How long an uncaptured authorisation stays open before the provider expires it. */
  readonly authorizationWindowMs: number;
}

export interface CustomerAction {
  readonly type: 'redirect' | 'sdk_challenge';
  readonly redirectUrl: string | null;
}

/** The provider's view of a payment, already translated to canonical terms by the connector. */
export interface ProviderSnapshot {
  readonly providerRef: string;
  readonly status: PaymentStatus;
  readonly authorized: Money | null;
  readonly captured: Money | null;
  readonly refunded: Money | null;
  /** Optional monotonic version from the provider, used to drop stale events. */
  readonly version: number | null;
  readonly action: CustomerAction | null;
}

export type RefundStatus = 'pending' | 'succeeded' | 'failed';

export interface RefundSnapshot {
  readonly providerRefundRef: string;
  readonly providerPaymentRef: string;
  readonly status: RefundStatus;
  readonly refundAmount: Money;
}

/** Canonical webhook event: state-based, not name-based (ADR 0001). */
export interface CanonicalEvent {
  readonly provider: ProviderId;
  readonly providerEventId: string;
  readonly occurredAt: Instant | null;
  readonly payment: ProviderSnapshot | null;
  readonly refund: RefundSnapshot | null;
  /**
   * Set when the event describes a delta (e.g. "this capture action succeeded") rather than full state.
   * Deltas can't be merged safely (two partial captures would look like one), so the orchestrator must
   * run the `sync` flow for this provider ref and apply the resulting snapshot instead.
   */
  readonly resyncRef: string | null;
}

export type RejectionType =
  'invalid_request' | 'authentication' | 'permission' | 'configuration' | 'not_found' | 'conflict';

/**
 * Classification of every provider call. Retry and failover rules depend only on this.
 * Adding a variant breaks every exhaustive switch over it (lint-enforced), so no caller can miss it.
 */
export type Outcome<T> =
  | { readonly kind: 'success'; readonly value: T }
  /** Accepted; the final result arrives asynchronously (webhook / poll). */
  | { readonly kind: 'pending'; readonly value: T }
  | { readonly kind: 'action_required'; readonly value: T; readonly action: CustomerAction }
  /** Issuer/provider said no. Never fail over: it looks like card testing and may double-attempt. */
  | {
      readonly kind: 'declined';
      readonly reason: DeclineReason;
      readonly declineKind: DeclineKind;
      readonly providerCode: string | null;
    }
  /** Our request was wrong or not allowed. Definitely no side effect. */
  | {
      readonly kind: 'rejected';
      readonly type: RejectionType;
      readonly providerCode: string | null;
      readonly message: string;
    }
  /** Definitely not executed (429, connect refused, 503 before processing). Safe to retry and to fail over. */
  | {
      readonly kind: 'retryable';
      readonly rateLimited: boolean;
      readonly retryAfterMs: number | null;
      readonly message: string;
    }
  /** May or may not have happened (timeout after send, 5xx). Never fail over; reconcile. */
  | { readonly kind: 'ambiguous'; readonly message: string };

/** True only when it is provably safe to try a different provider for the same payment. */
export function allowsFailover(outcome: Outcome<unknown>): boolean {
  switch (outcome.kind) {
    case 'retryable':
      return true;
    case 'rejected':
      return (
        outcome.type === 'authentication' || outcome.type === 'permission' || outcome.type === 'configuration'
      );
    case 'success':
    case 'pending':
    case 'action_required':
    case 'declined':
    case 'ambiguous':
      return false;
  }
}

/** True when retrying the same attempt (same idempotency key) is safe and useful. */
export function allowsRetry(outcome: Outcome<unknown>): boolean {
  switch (outcome.kind) {
    case 'retryable':
    case 'ambiguous':
      return true;
    case 'success':
    case 'pending':
    case 'action_required':
    case 'declined':
    case 'rejected':
      return false;
  }
}
