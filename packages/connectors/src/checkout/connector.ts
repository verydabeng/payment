import {
  err,
  instant,
  ok,
  parseProviderId,
  type CanonicalEvent,
  type Outcome,
  type ProviderId,
  type ProviderSnapshot,
  type RefundSnapshot,
  type Result,
} from '@payment/core';
import {
  anySecretMatches,
  classifyUnexpected,
  DAY_MS,
  HOUR_MS,
  header,
  hmacSha256Hex,
  minorAsNumber,
  moneyFromProvider,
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
import { ActionAccepted, Actions, ErrorBody, Event, Payment } from './schemas.ts';
import { declined, snapshot } from './mapping.ts';

function providerId(): ProviderId {
  const id = parseProviderId('checkout');
  if (!id.ok) throw new Error('invalid built-in provider id: checkout');
  return id.value;
}
const CHECKOUT: ProviderId = providerId();

function request(
  ctx: ConnectorContext,
  method: 'GET' | 'POST',
  path: string,
  idempotencyKey: string | null,
  body: Readonly<Record<string, unknown>> | null,
): Result<HttpRequest, ConnectorError> {
  const key = secret(ctx, 'secretKey');
  if (!key.ok) return key;
  const headers: Record<string, string> = { authorization: `Bearer ${key.value}` };
  if (body !== null) headers['content-type'] = 'application/json';
  if (idempotencyKey !== null) headers['cko-idempotency-key'] = idempotencyKey;
  return ok({
    method,
    url: `${ctx.baseUrl}${path}`,
    headers,
    body: body === null ? null : JSON.stringify(body),
  });
}

const is2xx = (res: HttpResponse): boolean => res.status >= 200 && res.status < 300;

function classifyError(res: HttpResponse): Outcome<never> {
  const body = parseJson(res.body, ErrorBody);
  const code = body.ok ? (body.value.error_codes?.[0] ?? body.value.error_type ?? null) : null;
  return classifyUnexpected(res, code);
}

/** A decline is HTTP 201 with approved:false (docs/providers/checkout.md §7). */
function paymentOutcome(res: HttpResponse): Outcome<ProviderSnapshot> {
  if (!is2xx(res)) return classifyError(res);
  const p = parseJson(res.body, Payment);
  if (!p.ok) return unparseable(p.error);
  if (p.value.approved === false || p.value.status === 'Declined') return declined(p.value.response_code);
  const snap = snapshot(p.value);
  if (snap === null) return unparseable('amount or currency');
  if (snap.status === 'requires_action') {
    return {
      kind: 'action_required',
      value: snap,
      action: snap.action ?? { type: 'sdk_challenge', redirectUrl: null },
    };
  }
  return snap.status === 'created' ? { kind: 'pending', value: snap } : { kind: 'success', value: snap };
}

/** Capture/void are asynchronous: 202 + action id; the result arrives by webhook. */
function acceptedAs(status: 'capture_pending' | 'void_pending') {
  return (res: HttpResponse, input: { providerRef: string }): Outcome<ProviderSnapshot> => {
    if (!is2xx(res)) return classifyError(res);
    const a = parseJson(res.body, ActionAccepted);
    if (!a.ok) return unparseable(a.error);
    return {
      kind: 'pending',
      value: {
        providerRef: input.providerRef,
        status,
        authorized: null,
        captured: null,
        refunded: null,
        version: null,
        action: null,
      },
    };
  };
}

const enc = encodeURIComponent;

const REFUND_EVENTS: Readonly<Record<string, RefundSnapshot['status']>> = {
  payment_refunded: 'succeeded',
  payment_refund_declined: 'failed',
  payment_refund_pending: 'pending',
};
/** Events whose payload is a delta (one action), not the payment's full state: re-sync instead. */
const RESYNC_EVENTS: ReadonlySet<string> = new Set([
  'payment_captured',
  'payment_capture_declined',
  'payment_capture_pending',
  'payment_void_declined',
]);
const STATE_EVENTS: Readonly<Record<string, ProviderSnapshot['status']>> = {
  payment_approved: 'authorized',
  payment_declined: 'declined',
  payment_voided: 'voided',
  payment_canceled: 'voided',
  payment_expired: 'expired',
};

export const checkout: Connector = {
  id: CHECKOUT,
  displayName: 'Checkout.com',
  capabilities: {
    currencies: 'any',
    partialCapture: true,
    multiplePartialRefunds: true,
    asyncPostAuthOperations: true,
    voidByIdempotencyKey: false,
    // Docs: 2xx responses cached 72h (docs/providers/checkout.md). 24h is deliberately shorter: past the
    // window recovery flags for review instead of resending, so erring short is the safe side.
    idempotencyWindowMs: 24 * HOUR_MS,
    authorizationWindowMs: 7 * DAY_MS, // ⚠️ scheme-dependent; 7 days is the common card default
  },
  config: { secrets: ['secretKey'], settings: ['processingChannelId'] },
  flows: {
    authorize: {
      build(input, ctx) {
        const amount = minorAsNumber(input.amount);
        if (!amount.ok) return err({ kind: 'unsupported', reason: amount.error });
        const channel = setting(ctx, 'processingChannelId');
        if (!channel.ok) return channel;
        const threeDs =
          input.returnUrl === null
            ? {}
            : { '3ds': { enabled: true }, success_url: input.returnUrl, failure_url: input.returnUrl };
        return request(ctx, 'POST', '/payments', input.attemptId, {
          source: { type: 'token', token: input.token },
          amount: amount.value,
          currency: input.amount.currency,
          reference: input.merchantReference,
          processing_channel_id: channel.value,
          capture: input.captureMode === 'automatic',
          metadata: { attempt_id: input.attemptId, payment_id: input.paymentId },
          ...threeDs,
        });
      },
      parse: paymentOutcome,
    },
    sync: {
      build: (input, ctx) => request(ctx, 'GET', `/payments/${enc(input.providerRef)}`, null, null),
      parse: paymentOutcome,
    },
    capture: {
      build(input, ctx) {
        const amount = minorAsNumber(input.amount);
        if (!amount.ok) return err({ kind: 'unsupported', reason: amount.error });
        return request(ctx, 'POST', `/payments/${enc(input.providerRef)}/captures`, input.idempotencyKey, {
          amount: amount.value,
        });
      },
      parse: acceptedAs('capture_pending'),
    },
    void: {
      build: (input, ctx) =>
        request(ctx, 'POST', `/payments/${enc(input.providerRef)}/voids`, input.idempotencyKey, {}),
      parse: acceptedAs('void_pending'),
    },
    refund: {
      build(input, ctx) {
        const amount = minorAsNumber(input.amount);
        if (!amount.ok) return err({ kind: 'unsupported', reason: amount.error });
        return request(ctx, 'POST', `/payments/${enc(input.providerRef)}/refunds`, input.idempotencyKey, {
          amount: amount.value,
          reference: input.idempotencyKey,
        });
      },
      parse(res, input): Outcome<RefundSnapshot> {
        if (!is2xx(res)) return classifyError(res);
        const a = parseJson(res.body, ActionAccepted);
        if (!a.ok) return unparseable(a.error);
        return {
          kind: 'pending',
          value: {
            providerRefundRef: a.value.action_id,
            providerPaymentRef: input.providerRef,
            status: 'pending',
            refundAmount: input.amount,
          },
        };
      },
    },
    refundSync: {
      build: (input, ctx) =>
        request(ctx, 'GET', `/payments/${enc(input.providerPaymentRef)}/actions`, null, null),
      parse(res, input): Outcome<RefundSnapshot> {
        if (!is2xx(res)) return classifyError(res);
        const actions = parseJson(res.body, Actions);
        if (!actions.ok) return unparseable(actions.error);
        const action = actions.value.find((a) => a.id === input.providerRefundRef);
        if (action === undefined) {
          return {
            kind: 'rejected',
            type: 'not_found',
            providerCode: null,
            message: 'refund action not found',
          };
        }
        if (action.amount === undefined || action.amount === null) return unparseable('refund action amount');
        const amount = moneyFromProvider(action.amount, input.currency);
        if (!amount.ok) return unparseable(amount.error);
        const status: RefundSnapshot['status'] =
          action.approved === true ? 'succeeded' : action.approved === false ? 'failed' : 'pending';
        const value: RefundSnapshot = {
          providerRefundRef: action.id,
          providerPaymentRef: input.providerPaymentRef,
          status,
          refundAmount: amount.value,
        };
        return status === 'pending' ? { kind: 'pending', value } : { kind: 'success', value };
      },
    },
  },
  webhooks: {
    async verify(webhook, secrets): Promise<Result<CanonicalEvent, WebhookError>> {
      const signature = header(webhook.headers, 'cko-signature');
      if (signature === null) return err({ kind: 'missing_signature' });
      const matched = await anySecretMatches(
        secrets,
        (key) => hmacSha256Hex(key, webhook.rawBody),
        (expected) => timingSafeEqual(signature, expected),
      );
      if (!matched) return err({ kind: 'bad_signature' });
      // No timestamp in the scheme: replay protection is the orchestrator's per-payment event-id dedupe
      // (`seenEvents`); an older replay is harmless because snapshots never move a payment backwards.

      const event = parseJson(webhook.rawBody, Event);
      if (!event.ok) return err({ kind: 'malformed', reason: event.error });
      const { id, type, created_on, data } = event.value;
      const at = instant(Date.parse(created_on));
      const base = { provider: CHECKOUT, providerEventId: id, occurredAt: at.ok ? at.value : null };
      const resync = ok({ ...base, payment: null, refund: null, resyncRef: data.id });

      const refundStatus = REFUND_EVENTS[type];
      if (refundStatus !== undefined) {
        if (!data.action_id || data.amount === undefined || data.amount === null || !data.currency)
          return resync;
        const amount = moneyFromProvider(data.amount, data.currency);
        if (!amount.ok) return err({ kind: 'malformed', reason: amount.error });
        return ok({
          ...base,
          payment: null,
          refund: {
            providerRefundRef: data.action_id,
            providerPaymentRef: data.id,
            status: refundStatus,
            refundAmount: amount.value,
          },
          resyncRef: null,
        });
      }
      if (RESYNC_EVENTS.has(type)) return resync;
      const status = STATE_EVENTS[type];
      if (status === undefined) return err({ kind: 'ignored', type });
      const authorized =
        status === 'authorized' && data.amount !== undefined && data.amount !== null && data.currency
          ? moneyFromProvider(data.amount, data.currency)
          : null;
      if (authorized !== null && !authorized.ok) return err({ kind: 'malformed', reason: authorized.error });
      return ok({
        ...base,
        payment: {
          providerRef: data.id,
          status,
          authorized: authorized?.value ?? null,
          captured: null,
          refunded: null,
          version: null,
          action: null,
        },
        refund: null,
        resyncRef: null,
      });
    },
  },
};
