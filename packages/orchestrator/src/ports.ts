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

/**
 * One provider-side operation (capture / void / refund), keyed by the caller's idempotency key.
 * Written BEFORE the provider call with everything needed to resend the identical request, so a
 * crash at any point leaves a resumable intent instead of a half-done operation.
 */
export type OperationRecord =
  | (OperationBase & { readonly kind: 'capture'; readonly amount: Money })
  | (OperationBase & { readonly kind: 'void' })
  | (OperationBase & { readonly kind: 'refund'; readonly amount: Money; readonly refundId: RefundId });

interface OperationBase {
  /** Sent to the provider; reused on every retry and on reconciliation. */
  readonly providerKey: string;
  /** True once the provider has definitely accepted or refused; false while the outcome is unknown. */
  readonly done: boolean;
  /** Resends are only safe inside the provider's idempotency window, measured from here. */
  readonly createdAt: Instant;
}

export interface AuthAttempt {
  readonly id: AttemptId;
  readonly provider: ProviderId;
  /** Replays of this attempt are only safe inside the provider's idempotency window. */
  readonly createdAt: Instant;
}

/** Why the payment's own alarm must fire, and when. */
export interface FollowUp {
  readonly reason: 'uncertain' | 'auth_expiry';
  readonly at: Instant;
  /** Consecutive scheduled wake-ups that left the payment unresolved. Drives backoff and review. */
  readonly attempts: number;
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
  readonly attempt: AuthAttempt | null;
  readonly triedProviders: readonly ProviderId[];
  readonly operations: Readonly<Record<string, OperationRecord>>;
  /**
   * When reconciliation must next look at this payment. Computed on EVERY write (see recovery.ts), so
   * it is durable in the same write as the state that needs it: a crash can't leave work unscheduled.
   */
  readonly followUp: FollowUp | null;
  /** Set when automatic recovery stopped making progress. A person must look; state is untouched. */
  readonly review: { readonly since: Instant; readonly reason: string } | null;
  /** Most recent provider event ids applied (bounded). Older duplicates are harmless: snapshots are monotonic. */
  readonly seenEvents: readonly string[];
}

/**
 * Storage for payment records. There is deliberately no blind `put`: every write is an atomic
 * read-modify-write against the CURRENT record, so a stale copy held across a provider call can
 * never overwrite a concurrent change (a webhook, another refund).
 */
export interface PaymentStore {
  get(id: PaymentId): Promise<PaymentRecord | null>;
  /** Store `record` unless one exists. Returns whichever record is stored afterwards. */
  insert(record: PaymentRecord): Promise<{ readonly inserted: boolean; readonly record: PaymentRecord }>;
  /**
   * Atomically replace the record with `change(current)`. Returning `current` itself writes nothing.
   * Implementations must not await anything but storage between the read and the write.
   */
  update(id: PaymentId, change: (current: PaymentRecord) => PaymentRecord): Promise<PaymentRecord | null>;
  findByProviderRef(provider: ProviderId, providerRef: string): Promise<PaymentId | null>;
}

/** Resolves a tenant's credentials + settings for a provider (ADR 0002/0003). */
export interface AccountResolver {
  resolve(tenant: TenantId, provider: ProviderId): Promise<ConnectorContext | null>;
}

export interface Clock {
  now(): Instant;
}

/** Uniform in [0, 1). Injected so backoff jitter is deterministic in tests. */
export interface Random {
  next(): number;
}

export interface RetryPolicy {
  /**
   * Tries per provider call inside ONE request (1 = no retry, 2 = one quick retry). Longer retry
   * chains belong to the payment's alarm, never to a request holding a connection: the type caps it.
   */
  readonly maxAttempts: 1 | 2;
  readonly baseDelayMs: number;
  sleep(ms: number): Promise<void>;
}

export interface Limits {
  /** Total time one request (or alarm run) may spend on provider calls. */
  readonly budgetMs: number;
  /** Upper bound for a single provider call. */
  readonly callTimeoutMs: number;
  /** Below this much remaining budget, a call is deferred to the alarm instead of started. */
  readonly minCallMs: number;
}

export interface RecoveryPolicy {
  /** First reconciliation delay; doubles per unresolved attempt (with jitter) up to `maxDelayMs`. */
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** After this many unresolved wake-ups the payment is flagged for review (and keeps retrying). */
  readonly reviewAfterAttempts: number;
}

/** Signals for people. Called after the write that caused them is durable. */
export interface Observer {
  reviewNeeded(payment: PaymentId, reason: string): void;
}

export interface OrchestratorDeps {
  readonly store: PaymentStore;
  readonly observer: Observer;
  readonly connectors: readonly Connector[];
  readonly accounts: AccountResolver;
  readonly transport: HttpTransport;
  readonly clock: Clock;
  readonly random: Random;
  readonly ids: IdGenerator;
  readonly retry: RetryPolicy;
  readonly limits: Limits;
  readonly recovery: RecoveryPolicy;
  /** Tenant's provider preference order; filtered by capability, account and token availability. */
  routing(tenant: TenantId): readonly ProviderId[];
}
