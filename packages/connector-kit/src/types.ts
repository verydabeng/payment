import type {
  AttemptId,
  CanonicalEvent,
  CaptureMode,
  CurrencyCode,
  Instant,
  Money,
  Outcome,
  PaymentId,
  ProviderCapabilities,
  ProviderId,
  ProviderSnapshot,
  RefundSnapshot,
  Result,
  SecretValue,
} from '@payment/core';

export interface HttpRequest {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

export interface HttpResponse {
  readonly status: number;
  /** Lower-cased header names. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Per-call configuration: resolved from the tenant's provider account (ADR 0002/0003). */
export interface ConnectorContext {
  readonly baseUrl: string;
  readonly secrets: Readonly<Record<string, SecretValue>>;
  readonly settings: Readonly<Record<string, string>>;
}

export interface AuthorizeInput {
  /** Also the provider idempotency key: retrying the same attempt is always safe. */
  readonly attemptId: AttemptId;
  readonly paymentId: PaymentId;
  readonly amount: Money;
  readonly captureMode: CaptureMode;
  /** Provider-scoped token (Stripe pm_…, Checkout.com tok_…, Square cnon:…). We never see raw card data. */
  readonly token: string;
  readonly merchantReference: string;
  readonly returnUrl: string | null;
}

export interface CaptureInput {
  readonly idempotencyKey: string;
  readonly providerRef: string;
  readonly amount: Money;
}

export interface VoidInput {
  readonly idempotencyKey: string;
  readonly providerRef: string;
}

export interface RefundInput {
  readonly idempotencyKey: string;
  readonly providerRef: string;
  readonly amount: Money;
}

export interface SyncInput {
  readonly providerRef: string;
}

export interface RefundSyncInput {
  readonly providerRefundRef: string;
  /** Some providers (Checkout.com) model refunds as actions under the payment, not standalone resources. */
  readonly providerPaymentRef: string;
  /** The payment's currency: not every provider repeats it on refund records. */
  readonly currency: CurrencyCode;
}

export type ConnectorError =
  | { readonly kind: 'missing_secret'; readonly name: string }
  | { readonly kind: 'missing_setting'; readonly name: string }
  | { readonly kind: 'unsupported'; readonly reason: string };

/**
 * One provider operation, split the Hyperswitch way: build the request, then classify the response.
 * `parse` sees every HTTP response (2xx and errors) and must return a canonical Outcome.
 */
export interface FlowSpec<In, Out> {
  build(input: In, ctx: ConnectorContext): Result<HttpRequest, ConnectorError>;
  parse(response: HttpResponse, input: In): Outcome<Out>;
}

export interface InboundWebhook {
  /** Lower-cased header names. */
  readonly headers: Readonly<Record<string, string>>;
  /** Exact bytes as received: signatures are computed over this. */
  readonly rawBody: string;
  /** Public URL the provider called (Square signs it). */
  readonly url: string;
}

export type WebhookError =
  | { readonly kind: 'missing_signature' }
  | { readonly kind: 'bad_signature' }
  | { readonly kind: 'stale_timestamp'; readonly ageSeconds: number }
  | { readonly kind: 'malformed'; readonly reason: string }
  /** Verified, but not an event we act on (e.g. customer.created). */
  | { readonly kind: 'ignored'; readonly type: string };

export interface WebhookHandler {
  verify(
    webhook: InboundWebhook,
    secrets: readonly SecretValue[],
    now: Instant,
  ): Promise<Result<CanonicalEvent, WebhookError>>;
}

export interface Connector {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  /** Secret and setting names the connector reads from ConnectorContext. */
  readonly config: { readonly secrets: readonly string[]; readonly settings: readonly string[] };
  readonly flows: {
    readonly authorize: FlowSpec<AuthorizeInput, ProviderSnapshot>;
    readonly sync: FlowSpec<SyncInput, ProviderSnapshot>;
    readonly capture: FlowSpec<CaptureInput, ProviderSnapshot>;
    readonly void: FlowSpec<VoidInput, ProviderSnapshot>;
    readonly refund: FlowSpec<RefundInput, RefundSnapshot>;
    readonly refundSync: FlowSpec<RefundSyncInput, RefundSnapshot>;
  };
  readonly webhooks: WebhookHandler;
}
