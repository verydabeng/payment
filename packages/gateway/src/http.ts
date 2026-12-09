import { z } from 'zod';
import {
  parseMajor,
  parsePaymentId,
  type Instant,
  type Money,
  type Payment,
  type PaymentId,
  type TenantId,
} from '@payment/core';
import { parseJson, type Logger } from '@payment/connector-kit';
import { connectorById } from '@payment/connectors';
import { readBody, MAX_BODY_BYTES } from './body.ts';
import { apiError, fromOrchestrator, type ApiError } from './errors.ts';
import type { PaymentService, TenantDirectory, TimelineEntry } from './ports.ts';
import { paymentView } from './view.ts';

export interface GatewayDeps {
  readonly payments: PaymentService;
  readonly tenants: TenantDirectory;
  readonly now: () => Instant;
  readonly logger: Logger;
  /** Public origin providers call (Square signs the exact URL). Defaults to the request origin. */
  readonly publicOrigin: string | null;
  /**
   * Requests this gateway instance (one per isolate) serves at once. Past it, new requests get 429
   * with Retry-After instead of queueing until the isolate runs out of memory: shedding load early
   * keeps latency bounded for the requests already admitted.
   */
  readonly maxInFlight: number;
  /** A payment's timeline (`GET /v1/payments/:id/timeline`), after the tenant owns it. */
  readonly timeline: (id: PaymentId) => Promise<readonly TimelineEntry[]>;
}

/** Per isolate. Requests mostly await a Durable Object, so this bounds memory, not CPU. */
export const DEFAULT_MAX_IN_FLIGHT = 512;

const AMOUNT = z
  .string()
  .max(24)
  .regex(/^\d+(\.\d+)?$/, 'decimal string in major units, e.g. "10.50"');

/** zod records have no size bound of their own: the sanctioned check (lint: payment/bounded-input). */
const maxEntries =
  (n: number) =>
  (r: object): boolean =>
    Object.keys(r).length <= n;

const CreatePayment = z.object({
  amount: AMOUNT,
  currency: z.string().length(3),
  capture_method: z.enum(['manual', 'automatic']).default('automatic'),
  reference: z.string().min(1).max(128),
  /** Provider id -> provider-scoped token. More than one enables failover. */
  payment_tokens: z
    .record(z.string().max(32), z.string().min(1).max(255))
    .refine((t) => Object.keys(t).length > 0, 'at least one token')
    .refine(maxEntries(8), 'at most 8 tokens'),
  return_url: z.url().max(2048).nullish(),
});
const AmountBody = z.object({ amount: AMOUNT.nullish() }).default({});

const tooLarge = apiError(
  413,
  'payload_too_large',
  `request body is larger than ${String(MAX_BODY_BYTES)} bytes`,
);

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fail = (e: ApiError): Response => json(e.status, { error: { type: e.type, message: e.message } });

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Payment id = f(tenant, idempotency key): a retried create lands on the same payment (and DO). */
export async function derivePaymentId(tenant: TenantId, idempotencyKey: string): Promise<PaymentId | null> {
  const r = parsePaymentId(`pay_${(await sha256Hex(`${tenant}\u0000${idempotencyKey}`)).slice(0, 26)}`);
  return r.ok ? r.value : null;
}

function idempotencyKey(req: Request): string | ApiError {
  const key = req.headers.get('idempotency-key');
  if (key === null || key.length === 0 || key.length > 255) {
    return apiError(
      400,
      'idempotency_key_missing',
      'Idempotency-Key header is missing or longer than 255 characters',
    );
  }
  return key;
}

function money(amount: string | null | undefined, currency: string): Money | null | ApiError {
  if (amount === null || amount === undefined) return null;
  const m = parseMajor(amount, currency);
  return m.ok ? m.value : apiError(422, 'invalid_amount', `amount is invalid (${m.error.kind})`);
}

const isError = (v: unknown): v is ApiError =>
  typeof v === 'object' && v !== null && 'status' in v && 'type' in v;

export function createGateway(d: GatewayDeps): (req: Request) => Promise<Response> {
  async function owned(tenant: TenantId, rawId: string): Promise<Payment | ApiError> {
    const id = parsePaymentId(rawId);
    const p = id.ok ? await d.payments.get(id.value) : null;
    // Another tenant's payment is indistinguishable from a missing one.
    return p?.tenantId === tenant ? p : apiError(404, 'not_found', 'payment not found');
  }

  async function api(req: Request, path: string[], tenant: TenantId): Promise<Response> {
    const [resource, rawId, action] = path;
    if (resource !== 'payments') return fail(apiError(404, 'not_found', 'route not found'));

    if (rawId === undefined && req.method === 'POST') {
      const key = idempotencyKey(req);
      if (isError(key)) return fail(key);
      const read = await readBody(req);
      if (!read.ok) return fail(tooLarge);
      const raw = read.value;
      const body = parseJson(raw, CreatePayment);
      if (!body.ok) return fail(apiError(400, 'invalid_request', body.error));
      const amount = money(body.value.amount, body.value.currency.toUpperCase());
      if (amount === null || isError(amount))
        return fail(amount ?? apiError(422, 'invalid_amount', 'amount is missing'));
      const paymentId = await derivePaymentId(tenant, key);
      if (paymentId === null) return fail(apiError(500, 'internal', 'payment id derivation failed'));
      const r = await d.payments.authorize({
        paymentId,
        tenantId: tenant,
        amount,
        captureMode: body.value.capture_method,
        merchantReference: body.value.reference,
        tokens: body.value.payment_tokens,
        returnUrl: body.value.return_url ?? null,
        requestHash: await sha256Hex(raw),
      });
      return r.ok ? json(201, paymentView(r.value)) : fail(fromOrchestrator(r.error));
    }

    if (rawId === undefined)
      return fail(apiError(405, 'method_not_allowed', 'method not allowed on /payments'));
    const p = await owned(tenant, rawId);
    if (isError(p)) return fail(p);
    if (req.method === 'GET' && action === undefined) return json(200, paymentView(p));
    if (req.method === 'GET' && action === 'timeline')
      return json(200, { object: 'list', data: await d.timeline(p.id) });
    if (req.method !== 'POST') return fail(apiError(405, 'method_not_allowed', 'method not allowed'));

    const key = idempotencyKey(req);
    if (isError(key)) return fail(key);
    const read = await readBody(req);
    if (!read.ok) return fail(tooLarge);
    const text = read.value;
    const body = parseJson(text === '' ? '{}' : text, AmountBody);
    if (!body.ok) return fail(apiError(400, 'invalid_request', body.error));
    const amount = money(body.value.amount, p.amount.currency);
    if (isError(amount)) return fail(amount);

    const result =
      action === 'capture'
        ? await d.payments.capture(p.id, amount, key)
        : action === 'void'
          ? await d.payments.void(p.id, key)
          : action === 'refunds'
            ? await d.payments.refund(p.id, amount, key)
            : null;
    if (result === null) return fail(apiError(404, 'not_found', 'route not found'));
    return result.ok ? json(200, paymentView(result.value)) : fail(fromOrchestrator(result.error));
  }

  async function webhook(req: Request, tenantRaw: string, providerRaw: string): Promise<Response> {
    const connector = connectorById(providerRaw);
    if (connector === null) return fail(apiError(404, 'not_found', 'provider not found'));
    const tenantFromPath = await d.tenants.webhookTenant(tenantRaw);
    if (tenantFromPath === null) return fail(apiError(404, 'not_found', 'webhook endpoint not found'));
    const secrets = await d.tenants.webhookSecrets(tenantFromPath, connector.id);
    const url = new URL(req.url);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const read = await readBody(req);
    if (!read.ok) return fail(tooLarge);
    const inbound = {
      headers,
      rawBody: read.value,
      url: `${d.publicOrigin ?? url.origin}${url.pathname}`,
    };
    const verified = await connector.webhooks.verify(inbound, secrets, d.now());
    if (!verified.ok) {
      if (verified.error.kind === 'ignored')
        return json(200, { received: true, ignored: verified.error.type });
      d.logger.log('warn', 'webhook rejected', { provider: connector.id, reason: verified.error.kind });
      return fail(apiError(400, 'invalid_webhook', `webhook rejected (${verified.error.kind})`));
    }
    const applied = await d.payments.applyEvent(verified.value);
    if (!applied.ok) {
      // Unknown payment (e.g. the event beat our own response): ask the provider to retry later.
      d.logger.log('info', 'webhook deferred', {
        provider: connector.id,
        event: verified.value.providerEventId,
      });
      return fail(apiError(503, 'retry_later', 'payment for this event is not known yet'));
    }
    return json(200, { received: true, result: applied.value });
  }

  const admission = { inFlight: 0 };
  const overloaded = (): Response =>
    new Response(
      JSON.stringify({ error: { type: 'overloaded', message: 'gateway is at capacity; retry shortly' } }),
      { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' } },
    );

  return async (req) => {
    const path = new URL(req.url).pathname.split('/').filter(Boolean);
    if (path[0] === 'health') return json(200, { ok: true });
    if (admission.inFlight >= d.maxInFlight) {
      d.logger.log('warn', 'load shed', { inFlight: admission.inFlight });
      return overloaded();
    }
    admission.inFlight += 1;
    try {
      if (path[0] === 'webhooks' && path.length === 3 && req.method === 'POST') {
        return await webhook(req, path[1] ?? '', path[2] ?? '');
      }
      if (path[0] === 'v1') {
        const tenant = await d.tenants.authenticate(req.headers.get('authorization'));
        if (tenant === null) return fail(apiError(401, 'unauthenticated', 'API key is missing or invalid'));
        return await api(req, path.slice(1), tenant);
      }
      return fail(apiError(404, 'not_found', 'route not found'));
    } catch (e) {
      d.logger.log('error', 'unhandled', { error: e instanceof Error ? e.message : 'unknown' });
      return fail(apiError(500, 'internal', 'internal error'));
    } finally {
      admission.inFlight -= 1;
    }
  };
}
