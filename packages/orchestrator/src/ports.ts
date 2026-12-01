import type {
  AttemptId,
  IdGenerator,
  Instant,
  Money,
  Payment,
  PaymentId,
  ProviderId,
  RefundId,
  TenantId,
} from '@payment/core';
import type { Connector, ConnectorContext, HttpTransport } from '@payment/connector-kit';

/** One provider-side operation (capture / void / refund), keyed by the caller's idempotency key. */
export interface OperationRecord {
  readonly kind: 'capture' | 'void' | 'refund';
  /** Sent to the provider; reused on every retry and on reconciliation. */
  readonly providerKey: string;
  readonly refundId: RefundId | null;
  /** Planned amount, fixed on first execution so a resumed operation sends the same request. */
  readonly amount: Money | null;
  /** True once the provider has definitely accepted or refused; false while the outcome is unknown. */
  readonly done: boolean;
}

/** Everything the orchestrator persists per payment. One writer per payment (a Durable Object in prod). */
export interface PaymentRecord {
  readonly payment: Payment;
  /** Hash of the create request, so a reused idempotency key with a different body is refused. */
  readonly requestHash: string;
  /** Provider-scoped payment tokens. Failover is only possible to providers we hold a token for. */
  readonly tokens: Readonly<Record<string, string>>;
  readonly returnUrl: string | null;
  /** The authorisation attempt that may have reached a provider. Persisted BEFORE the call. */
  readonly attempt: { readonly id: AttemptId; readonly provider: ProviderId } | null;
  readonly triedProviders: readonly ProviderId[];
  readonly operations: Readonly<Record<string, OperationRecord>>;
}

export interface PaymentStore {
  get(id: PaymentId): Promise<PaymentRecord | null>;
  put(record: PaymentRecord): Promise<void>;
  findByProviderRef(provider: ProviderId, providerRef: string): Promise<PaymentId | null>;
  /** Dedupe for at-least-once webhooks. Mark only after the event was applied. */
  isEventSeen(provider: ProviderId, eventId: string): Promise<boolean>;
  markEventSeen(provider: ProviderId, eventId: string): Promise<void>;
}

/** Resolves a tenant's credentials + settings for a provider (ADR 0002/0003). */
export interface AccountResolver {
  resolve(tenant: TenantId, provider: ProviderId): Promise<ConnectorContext | null>;
}

export interface Clock {
  now(): Instant;
}

export interface RetryPolicy {
  /** Total tries per provider call (1 = no retry). */
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  sleep(ms: number): Promise<void>;
}

export interface OrchestratorDeps {
  readonly store: PaymentStore;
  readonly connectors: readonly Connector[];
  readonly accounts: AccountResolver;
  readonly transport: HttpTransport;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly retry: RetryPolicy;
  /** Tenant's provider preference order; filtered by capability, account and token availability. */
  routing(tenant: TenantId): readonly ProviderId[];
}
