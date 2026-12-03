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
  classifyUnexpected,
  DAY_MS,
  HOUR_MS,
  formEncode,
  header,
  hmacSha256Hex,
  minorAsNumber,
  parseJson,
  secret,
  timingSafeEqual,
  unparseable,
  type Connector,
  type ConnectorContext,
  type ConnectorError,
  type FormValue,
  type HttpRequest,
  type HttpResponse,
  type WebhookError,
} from '@payment/connector-kit';
import { ErrorBody, Event, PaymentIntent, Refund } from './schemas.ts';
import { declined, outcomeOf, refundOutcome, snapshot } from './mapping.ts';

/** Pinned so account-level default changes can't alter response shapes (docs/providers/stripe.md §1). */
export const STRIPE_VERSION = '2025-09-30.clover';
const TOLERANCE_SECONDS = 300;

function providerId(): ProviderId {
  const id = parseProviderId('stripe');
  if (!id.ok) throw new Error('invalid built-in provider id: stripe');
  return id.value;
}
const STRIPE: ProviderId = providerId();

function post(
  ctx: ConnectorContext,
  path: string,
  idempotencyKey: string,
  params: Readonly<Record<string, FormValue>>,
): Result<HttpRequest, ConnectorError> {
  const key = secret(ctx, 'secretKey');
  if (!key.ok) return key;
  return ok({
    method: 'POST',
    url: `${ctx.baseUrl}${path}`,
    headers: {
      authorization: `Bearer ${key.value}`,
      'content-type': 'application/x-www-form-urlencoded',
      'idempotency-key': idempotencyKey,
      'stripe-version': STRIPE_VERSION,
    },
    body: formEncode(params),
  });
}

function get(ctx: ConnectorContext, path: string): Result<HttpRequest, ConnectorError> {
  const key = secret(ctx, 'secretKey');
  if (!key.ok) return key;
  return ok({
    method: 'GET',
    url: `${ctx.baseUrl}${path}`,
    headers: { authorization: `Bearer ${key.value}`, 'stripe-version': STRIPE_VERSION },
    body: null,
  });
}

/** Shared error path: 402 card errors are declines (possibly carrying the PI), everything else is generic. */
function classifyError(res: HttpResponse): Outcome<never> {
  const body = parseJson(res.body, ErrorBody);
  const code = body.ok ? (body.value.error.code ?? null) : null;
  if (res.status === 402 && body.ok) return declined(body.value.error.decline_code, body.value.error.code);
  // Stripe-Should-Retry overrides our guess for a request that was not executed.
  if (header(res.headers, 'stripe-should-retry') === 'true' && res.status === 409) {
    return { kind: 'retryable', rateLimited: false, retryAfterMs: 1000, message: 'stripe: should retry' };
  }
  if (res.status === 424)
    return { kind: 'retryable', rateLimited: false, retryAfterMs: null, message: 'HTTP 424' };
  return classifyUnexpected(res, code);
}

function paymentIntentOutcome(res: HttpResponse): ReturnType<typeof outcomeOf> {
  if (res.status < 200 || res.status >= 300) return classifyError(res);
  const pi = parseJson(res.body, PaymentIntent);
  return pi.ok ? outcomeOf(pi.value) : unparseable(pi.error);
}

function refundResponse(res: HttpResponse): ReturnType<typeof refundOutcome> {
  if (res.status < 200 || res.status >= 300) return classifyError(res);
  const r = parseJson(res.body, Refund);
  return r.ok ? refundOutcome(r.value) : unparseable(r.error);
}

const enc = encodeURIComponent;

function parseSignatureHeader(value: string): { t: number; v1: string[] } | null {
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of value.split(',')) {
    const [k, v] = part.split('=', 2);
    if (k === undefined || v === undefined) continue;
    if (k.trim() === 't') t = Number(v);
    if (k.trim() === 'v1') v1.push(v.trim());
  }
  return t !== null && Number.isSafeInteger(t) && v1.length > 0 ? { t, v1 } : null;
}

export const stripe: Connector = {
  id: STRIPE,
  displayName: 'Stripe',
  capabilities: {
    currencies: 'any',
    partialCapture: true,
    multiplePartialRefunds: true,
    asyncPostAuthOperations: false,
    voidByIdempotencyKey: false,
    idempotencyWindowMs: 24 * HOUR_MS, // docs: keys kept "at least 24 hours"
    authorizationWindowMs: 7 * DAY_MS, // card auths expire after ~7 days
  },
  config: { secrets: ['secretKey'], settings: [] },
  flows: {
    authorize: {
      build(input, ctx) {
        const amount = minorAsNumber(input.amount);
        if (!amount.ok) return err({ kind: 'unsupported', reason: amount.error });
        return post(ctx, '/v1/payment_intents', input.attemptId, {
          amount: amount.value,
          currency: input.amount.currency.toLowerCase(),
          payment_method: input.token,
          confirm: true,
          capture_method: input.captureMode,
          return_url: input.returnUrl,
          description: input.merchantReference,
          metadata: {
            attempt_id: input.attemptId,
            payment_id: input.paymentId,
            merchant_reference: input.merchantReference,
          },
        });
      },
      parse: paymentIntentOutcome,
    },
    sync: {
      build: (input, ctx) => get(ctx, `/v1/payment_intents/${enc(input.providerRef)}`),
      parse: paymentIntentOutcome,
    },
    capture: {
      build(input, ctx) {
        const amount = minorAsNumber(input.amount);
        if (!amount.ok) return err({ kind: 'unsupported', reason: amount.error });
        return post(ctx, `/v1/payment_intents/${enc(input.providerRef)}/capture`, input.idempotencyKey, {
          amount_to_capture: amount.value,
        });
      },
      parse: paymentIntentOutcome,
    },
    void: {
      build: (input, ctx) =>
        post(ctx, `/v1/payment_intents/${enc(input.providerRef)}/cancel`, input.idempotencyKey, {}),
      parse: paymentIntentOutcome,
    },
    refund: {
      build(input, ctx) {
        const amount = minorAsNumber(input.amount);
        if (!amount.ok) return err({ kind: 'unsupported', reason: amount.error });
        return post(ctx, '/v1/refunds', input.idempotencyKey, {
          payment_intent: input.providerRef,
          amount: amount.value,
          metadata: { idempotency_key: input.idempotencyKey },
        });
      },
      parse: refundResponse,
    },
    refundSync: {
      build: (input, ctx) => get(ctx, `/v1/refunds/${enc(input.providerRefundRef)}`),
      parse: refundResponse,
    },
  },
  webhooks: {
    async verify(webhook, secrets, now): Promise<Result<CanonicalEvent, WebhookError>> {
      const raw = header(webhook.headers, 'stripe-signature');
      if (raw === null) return err({ kind: 'missing_signature' });
      const sig = parseSignatureHeader(raw);
      if (sig === null) return err({ kind: 'malformed', reason: 'stripe-signature header' });

      let matched = false;
      for (const s of secrets) {
        const expected = await hmacSha256Hex(s.reveal(), `${String(sig.t)}.${webhook.rawBody}`);
        if (sig.v1.some((v) => timingSafeEqual(v, expected))) matched = true;
      }
      if (!matched) return err({ kind: 'bad_signature' });

      const ageSeconds = Math.abs(Math.floor(now / 1000) - sig.t);
      if (ageSeconds > TOLERANCE_SECONDS) return err({ kind: 'stale_timestamp', ageSeconds });

      const event = parseJson(webhook.rawBody, Event);
      if (!event.ok) return err({ kind: 'malformed', reason: event.error });
      const at = instant(event.value.created * 1000);
      const base = { provider: STRIPE, providerEventId: event.value.id, occurredAt: at.ok ? at.value : null };
      const obj = event.value.data.object;

      if (event.value.type.startsWith('payment_intent.')) {
        const pi = PaymentIntent.safeParse(obj);
        if (!pi.success) return err({ kind: 'malformed', reason: 'payment_intent object' });
        const snap = snapshot(pi.data);
        if (snap === null) return err({ kind: 'malformed', reason: 'amount or currency' });
        return ok({ ...base, payment: snap, refund: null, resyncRef: null });
      }
      if (event.value.type.startsWith('refund.')) {
        const r = Refund.safeParse(obj);
        if (!r.success) return err({ kind: 'malformed', reason: 'refund object' });
        const o = refundOutcome(r.data);
        if (o.kind !== 'success' && o.kind !== 'pending')
          return err({ kind: 'malformed', reason: 'refund amount' });
        return ok({ ...base, payment: null, refund: o.value, resyncRef: null });
      }
      return err({ kind: 'ignored', type: event.value.type });
    },
  },
};
