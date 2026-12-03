import {
  err,
  instant,
  ok,
  parseProviderId,
  type CanonicalEvent,
  type Outcome,
  type ProviderId,
  type Result,
} from '@payment/core';
import {
  anySecretMatches,
  classifyUnexpected,
  DAY_MS,
  HOUR_MS,
  header,
  hmacSha256Base64,
  minorAsNumber,
  parseJson,
  secret,
  setting,
  timingSafeEqual,
  unparseable,
  type Connector,
  type ConnectorContext,
  type ConnectorError,
  type HttpRequest,
  type HttpResponse,
  type WebhookError,
} from '@payment/connector-kit';
import { ErrorBody, Event, PaymentResponse, RefundResponse } from './schemas.ts';
import { declined, paymentOutcome, refundOutcome, refundSnapshot, snapshot } from './mapping.ts';

/** Pinned API version (docs/providers/square.md §1). ⚠️ confirm against the sandbox. */
export const SQUARE_VERSION = '2025-10-16';

function providerId(): ProviderId {
  const id = parseProviderId('square');
  if (!id.ok) throw new Error('invalid built-in provider id: square');
  return id.value;
}
const SQUARE: ProviderId = providerId();

function request(
  ctx: ConnectorContext,
  method: 'GET' | 'POST',
  path: string,
  body: Readonly<Record<string, unknown>> | null,
): Result<HttpRequest, ConnectorError> {
  const token = secret(ctx, 'accessToken');
  if (!token.ok) return token;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token.value}`,
    'square-version': SQUARE_VERSION,
  };
  if (body !== null) headers['content-type'] = 'application/json';
  return ok({
    method,
    url: `${ctx.baseUrl}${path}`,
    headers,
    body: body === null ? null : JSON.stringify(body),
  });
}

/** A decline is HTTP 400 (or 402 for SCA) with category PAYMENT_METHOD_ERROR (docs/providers/square.md §7). */
function classifyError(res: HttpResponse): Outcome<never> {
  const body = parseJson(res.body, ErrorBody);
  const first = body.ok ? body.value.errors[0] : undefined;
  if (first !== undefined && (first.category === 'PAYMENT_METHOD_ERROR' || res.status === 402))
    return declined(first.code);
  return classifyUnexpected(res, first?.code ?? null);
}

const is2xx = (res: HttpResponse): boolean => res.status >= 200 && res.status < 300;

function parsePayment(res: HttpResponse): ReturnType<typeof paymentOutcome> {
  if (!is2xx(res)) return classifyError(res);
  const body = parseJson(res.body, PaymentResponse);
  return body.ok ? paymentOutcome(body.value.payment) : unparseable(body.error);
}

function parseRefund(res: HttpResponse): ReturnType<typeof refundOutcome> {
  if (!is2xx(res)) return classifyError(res);
  const body = parseJson(res.body, RefundResponse);
  return body.ok ? refundOutcome(body.value.refund) : unparseable(body.error);
}

const enc = encodeURIComponent;

export const square: Connector = {
  id: SQUARE,
  displayName: 'Square',
  capabilities: {
    // One currency per location; the tenant's provider account config decides which.
    currencies: 'any',
    partialCapture: false,
    multiplePartialRefunds: true,
    asyncPostAuthOperations: false,
    voidByIdempotencyKey: true,
    idempotencyWindowMs: 24 * HOUR_MS, // ⚠️ retention undocumented: assume 24h until verified in sandbox
    authorizationWindowMs: 7 * DAY_MS, // delay_duration default for card-not-present
  },
  config: { secrets: ['accessToken'], settings: ['locationId'] },
  flows: {
    authorize: {
      build(input, ctx) {
        const amount = minorAsNumber(input.amount);
        if (!amount.ok) return err({ kind: 'unsupported', reason: amount.error });
        const location = setting(ctx, 'locationId');
        if (!location.ok) return location;
        return request(ctx, 'POST', '/v2/payments', {
          idempotency_key: input.attemptId,
          source_id: input.token,
          amount_money: { amount: amount.value, currency: input.amount.currency },
          location_id: location.value,
          reference_id: input.merchantReference.slice(0, 40),
          autocomplete: input.captureMode === 'automatic',
          note: `payment ${input.paymentId}`,
        });
      },
      parse: parsePayment,
    },
    sync: {
      build: (input, ctx) => request(ctx, 'GET', `/v2/payments/${enc(input.providerRef)}`, null),
      parse: parsePayment,
    },
    capture: {
      // Full capture only (capabilities.partialCapture = false); the core refuses partial amounts before we get here.
      build: (input, ctx) => request(ctx, 'POST', `/v2/payments/${enc(input.providerRef)}/complete`, {}),
      parse: parsePayment,
    },
    void: {
      build: (input, ctx) => request(ctx, 'POST', `/v2/payments/${enc(input.providerRef)}/cancel`, {}),
      parse: parsePayment,
    },
    refund: {
      build(input, ctx) {
        const amount = minorAsNumber(input.amount);
        if (!amount.ok) return err({ kind: 'unsupported', reason: amount.error });
        return request(ctx, 'POST', '/v2/refunds', {
          idempotency_key: input.idempotencyKey,
          payment_id: input.providerRef,
          amount_money: { amount: amount.value, currency: input.amount.currency },
        });
      },
      parse: parseRefund,
    },
    refundSync: {
      build: (input, ctx) => request(ctx, 'GET', `/v2/refunds/${enc(input.providerRefundRef)}`, null),
      parse: parseRefund,
    },
  },
  webhooks: {
    async verify(webhook, secrets): Promise<Result<CanonicalEvent, WebhookError>> {
      const signature = header(webhook.headers, 'x-square-hmacsha256-signature');
      if (signature === null) return err({ kind: 'missing_signature' });
      // Signed over the exact registered notification URL + body: the URL must match byte for byte.
      const matched = await anySecretMatches(
        secrets,
        (key) => hmacSha256Base64(key, webhook.url + webhook.rawBody),
        (expected) => timingSafeEqual(signature, expected),
      );
      if (!matched) return err({ kind: 'bad_signature' });

      const event = parseJson(webhook.rawBody, Event);
      if (!event.ok) return err({ kind: 'malformed', reason: event.error });
      const at = instant(Date.parse(event.value.created_at));
      const base = {
        provider: SQUARE,
        providerEventId: event.value.event_id,
        occurredAt: at.ok ? at.value : null,
        resyncRef: null,
      };
      // Generic payment.updated / refund.updated events: map the object's state, not the event name.
      const { payment, refund } = event.value.data.object;
      if (payment) {
        const snap = snapshot(payment);
        return snap === null
          ? err({ kind: 'malformed', reason: 'payment amount' })
          : ok({ ...base, payment: snap, refund: null });
      }
      if (refund) {
        const snap = refundSnapshot(refund);
        return snap === null
          ? err({ kind: 'malformed', reason: 'refund amount' })
          : ok({ ...base, payment: null, refund: snap });
      }
      return err({ kind: 'ignored', type: event.value.type });
    },
  },
};
