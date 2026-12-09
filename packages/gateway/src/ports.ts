import type {
  Money,
  Payment,
  PaymentId,
  ProviderId,
  Result,
  SecretValue,
  TenantId,
  CanonicalEvent,
} from '@payment/core';
import type { AuthorizeCommand, EventResult, OrchestratorError } from '@payment/orchestrator';

/** What the HTTP layer needs. The Orchestrator satisfies it in-process; the Worker forwards to Durable Objects. */
export interface PaymentService {
  authorize(cmd: AuthorizeCommand): Promise<Result<Payment, OrchestratorError>>;
  get(id: PaymentId): Promise<Payment | null>;
  capture(
    id: PaymentId,
    amount: Money | null,
    idempotencyKey: string,
  ): Promise<Result<Payment, OrchestratorError>>;
  void(id: PaymentId, idempotencyKey: string): Promise<Result<Payment, OrchestratorError>>;
  refund(
    id: PaymentId,
    amount: Money | null,
    idempotencyKey: string,
  ): Promise<Result<Payment, OrchestratorError>>;
  applyEvent(event: CanonicalEvent): Promise<Result<EventResult, OrchestratorError>>;
}

export interface TenantDirectory {
  /** Resolve the tenant from an `Authorization: Bearer pk_…` header, or null. */
  authenticate(authorization: string | null): Promise<TenantId | null>;
  /** Resolve the tenant segment of a webhook URL (`/webhooks/<tenant>/<provider>`), or null. */
  webhookTenant(raw: string): Promise<TenantId | null>;
  /** All currently-valid webhook signing secrets for a tenant's provider endpoint (rotation = several). */
  webhookSecrets(tenant: TenantId, provider: ProviderId): Promise<readonly SecretValue[]>;
}

/** One step in a payment's story, for people watching it (demo UI, support). Never secret values. */
export interface TimelineEntry {
  /** Epoch ms. */
  readonly at: number;
  readonly kind: 'request' | 'provider' | 'status' | 'refund' | 'webhook' | 'recovery' | 'review';
  readonly text: string;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
}
