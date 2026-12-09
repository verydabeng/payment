import { z } from 'zod';
import { hmacSha256Base64, parseJson, type HttpRequest, type HttpResponse } from '@payment/connector-kit';
import {
  isoAt,
  minor,
  ProviderSimulator,
  simReply,
  wire,
  type SimOp,
  type SimRequest,
} from '../simulator.ts';
import type { Payment } from './schemas.ts';

const Body = z.object({
  idempotency_key: z.string().nullish(),
  source_id: z.string().nullish(),
  payment_id: z.string().nullish(),
  amount_money: z.object({ amount: z.number().int().nonnegative(), currency: z.string() }).nullish(),
  autocomplete: z.boolean().nullish(),
});
type Body = z.infer<typeof Body>;

interface SimPayment {
  readonly id: string;
  readonly currency: string;
  readonly amount: bigint;
  status: Payment['status'];
  refunded: bigint;
}
interface SimRefund {
  readonly id: string;
  readonly paymentId: string;
  readonly currency: string;
  readonly amount: bigint;
}

/**
 * Fake of the Square API subset we use. Behaviour is driven by `source_id` (Square's nonces), plus
 * the shared fault tokens (`../simulator.ts`):
 *   cnon:card-nonce-ok                      approve (any unknown nonce approves too)
 *   cnon:card-nonce-declined                400 PAYMENT_METHOD_ERROR / INSUFFICIENT_FUNDS
 *   cnon:card-nonce-requires-verification   402 CARD_DECLINED_VERIFICATION_REQUIRED (SCA)
 *   cnon:sim_timeout_after_processing       processes, then the response is lost (ambiguous)
 *   cnon:sim_unreachable                    connection refused (provably not sent)
 *   cnon:sim_capture_timeout / cnon:sim_refund_timeout / cnon:sim_chaotic_webhooks   profiles (see base)
 * Webhooks: payment.created / payment.updated / refund.created carrying the full object, signed over
 * the notification URL + body, like Square.
 * The idempotency key is in the body, as on the real API. Complete and cancel carry no key; repeating
 * one on a payment already in that state answers 200, so a resumed call is harmless.
 */
export class SquareSimulator extends ProviderSimulator {
  readonly provider = 'square';
  readonly #payments = new Map<string, SimPayment>();
  readonly #refunds = new Map<string, SimRefund>();

  /** Provider-side truth, so tests can prove we never charge, capture or refund more than we record. */
  ledger(): { payments: number; captured: bigint; refunded: bigint } {
    const all = [...this.#payments.values()];
    return {
      payments: all.length,
      captured: all.filter((p) => p.status === 'COMPLETED').reduce((sum, p) => sum + p.amount, 0n),
      refunded: all.reduce((sum, p) => sum + p.refunded, 0n),
    };
  }

  async signWebhook(secret: string, url: string, body: string): Promise<Record<string, string>> {
    return { 'x-square-hmacsha256-signature': await hmacSha256Base64(secret, url + body) };
  }

  protected describe(request: HttpRequest): SimRequest {
    const body = request.body === null ? null : parseJson(request.body, Body);
    const value = body?.ok === true ? body.value : null;
    const path = new URL(request.url).pathname;
    const [, resource, id, action] = path.split('/').filter(Boolean);
    const op: SimOp =
      request.method === 'GET'
        ? 'read'
        : resource === 'refunds'
          ? 'refund'
          : id === undefined
            ? 'create'
            : action === 'complete'
              ? 'capture'
              : action === 'cancel'
                ? 'void'
                : 'other';
    return {
      request,
      path,
      idempotencyKey: value?.idempotency_key ?? null,
      token: op === 'create' ? (value?.source_id ?? null) : null,
      op,
      ref: op === 'refund' ? (value?.payment_id ?? null) : (id ?? null),
    };
  }

  protected keyConflict(): HttpResponse {
    return error(400, 'INVALID_REQUEST_ERROR', 'IDEMPOTENCY_KEY_REUSED');
  }

  protected route({ request, path, token }: SimRequest): HttpResponse {
    const parsed = request.body === null ? null : parseJson(request.body, Body);
    if (parsed !== null && !parsed.ok) return error(400, 'INVALID_REQUEST_ERROR', 'INVALID_VALUE');
    const body: Body = parsed?.value ?? {};
    const [, resource, id, action] = path.split('/').filter(Boolean); // v2, resource, id?, action?
    if (resource === 'payments' && id === undefined && request.method === 'POST')
      return this.#create(body, token);
    if (resource === 'payments' && id !== undefined) {
      const p = this.#payments.get(id);
      if (p === undefined) return notFound();
      if (request.method === 'GET' && action === undefined) return simReply(200, { payment: view(p) });
      if (request.method === 'POST' && action === 'complete') return this.#move(p, 'COMPLETED');
      if (request.method === 'POST' && action === 'cancel') return this.#move(p, 'CANCELED');
      return notFound();
    }
    if (resource === 'refunds' && id === undefined && request.method === 'POST') return this.#refund(body);
    if (resource === 'refunds' && id !== undefined && request.method === 'GET') {
      const r = this.#refunds.get(id);
      return r === undefined ? notFound() : simReply(200, { refund: refundView(r) });
    }
    return notFound();
  }

  #create(body: Body, token: string | null): HttpResponse {
    if (body.amount_money === undefined || body.amount_money === null)
      return error(400, 'INVALID_REQUEST_ERROR', 'MISSING_REQUIRED_PARAMETER');
    if (token === 'cnon:card-nonce-declined') return error(400, 'PAYMENT_METHOD_ERROR', 'INSUFFICIENT_FUNDS');
    if (token === 'cnon:card-nonce-requires-verification')
      return error(402, 'PAYMENT_METHOD_ERROR', 'CARD_DECLINED_VERIFICATION_REQUIRED');
    const p: SimPayment = {
      id: this.nextId('sq_sim_'),
      currency: body.amount_money.currency,
      amount: minor(body.amount_money.amount),
      status: body.autocomplete === false ? 'APPROVED' : 'COMPLETED',
      refunded: 0n,
    };
    this.#payments.set(p.id, p);
    this.remember(p.id, token);
    this.#paymentEvent(p, 'payment.created');
    return simReply(200, { payment: view(p) });
  }

  #move(p: SimPayment, to: 'COMPLETED' | 'CANCELED'): HttpResponse {
    if (p.status === 'APPROVED') {
      p.status = to;
      this.#paymentEvent(p, 'payment.updated');
    }
    if (p.status !== to) return error(400, 'INVALID_REQUEST_ERROR', 'BAD_REQUEST');
    return simReply(200, { payment: view(p) });
  }

  #refund(body: Body): HttpResponse {
    const p = this.#payments.get(body.payment_id ?? '');
    if (p === undefined) return notFound();
    const amount = minor(body.amount_money?.amount);
    if (p.status !== 'COMPLETED' || amount <= 0n || p.refunded + amount > p.amount)
      return error(400, 'INVALID_REQUEST_ERROR', 'REFUND_AMOUNT_INVALID');
    p.refunded += amount;
    const r: SimRefund = { id: this.nextId('sqr_sim_'), paymentId: p.id, currency: p.currency, amount };
    this.#refunds.set(r.id, r);
    const refund = refundView(r);
    this.emit(p.id, (id) => this.#event(id, 'refund.created', 'refund', r.id, { refund }));
    this.#paymentEvent(p, 'payment.updated');
    return simReply(200, { refund });
  }

  #paymentEvent(p: SimPayment, type: string): void {
    const payment = view(p);
    this.emit(p.id, (id) => this.#event(id, type, 'payment', p.id, { payment }));
  }

  #event(id: string, type: string, objectType: string, objectId: string, object: unknown): unknown {
    return {
      merchant_id: 'M_SIM',
      type,
      event_id: id,
      created_at: isoAt(this.now()),
      data: { type: objectType, id: objectId, object },
    };
  }
}

const error = (status: number, category: string, code: string): HttpResponse =>
  simReply(status, { errors: [{ category, code, detail: 'simulated' }] });
const notFound = (): HttpResponse => error(404, 'INVALID_REQUEST_ERROR', 'NOT_FOUND');

const view = (p: SimPayment): Record<string, unknown> => {
  const money = { amount: wire(p.amount), currency: p.currency };
  return {
    id: p.id,
    status: p.status,
    amount_money: money,
    approved_money: money,
    ...(p.refunded === 0n ? {} : { refunded_money: { amount: wire(p.refunded), currency: p.currency } }),
  };
};

const refundView = (r: SimRefund): Record<string, unknown> => ({
  id: r.id,
  status: 'COMPLETED',
  amount_money: { amount: wire(r.amount), currency: r.currency },
  payment_id: r.paymentId,
});
