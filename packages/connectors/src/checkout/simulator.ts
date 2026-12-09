import { z } from 'zod';
import { parseJson, type HttpRequest, type HttpResponse } from '@payment/connector-kit';
import { minor, ProviderSimulator, simReply, wire, type SimRequest } from '../simulator.ts';
import type { PaymentStatus } from './schemas.ts';

const Body = z.object({
  source: z.object({ token: z.string() }).nullish(),
  amount: z.number().int().nonnegative().nullish(),
  currency: z.string().nullish(),
  capture: z.boolean().nullish(),
});
type Body = z.infer<typeof Body>;

interface Action {
  readonly id: string;
  readonly type: 'Authorization' | 'Capture' | 'Void' | 'Refund';
  readonly amount: bigint;
}
interface SimPayment {
  readonly id: string;
  readonly currency: string;
  status: PaymentStatus;
  readonly authorized: bigint;
  captured: bigint;
  refunded: bigint;
  readonly actions: Action[];
  readonly redirect: string | null;
}

/**
 * Fake of the Checkout.com API subset we use. Behaviour is driven by `source.token`, plus the shared
 * fault tokens (`../simulator.ts`):
 *   tok_sim_approve                   approve (any unknown token approves too)
 *   tok_sim_decline                   201 approved:false, response code 20051 (insufficient funds)
 *   tok_sim_3ds                       202 Pending with a redirect link (3DS)
 *   tok_sim_timeout_after_processing  processes, then the response is lost (ambiguous)
 *   tok_sim_unreachable               connection refused (provably not sent)
 * Captures, voids and refunds answer 202 + action id, like the real API; the state changes at once,
 * so a later GET (or, from step 3 of plans/showcase, a webhook) shows the result.
 */
export class CheckoutSimulator extends ProviderSimulator {
  readonly #payments = new Map<string, SimPayment>();

  /** Provider-side truth, so tests can prove we never charge, capture or refund more than we record. */
  ledger(): { payments: number; captured: bigint; refunded: bigint } {
    const all = [...this.#payments.values()];
    return {
      payments: all.length,
      captured: all.reduce((sum, p) => sum + p.captured, 0n),
      refunded: all.reduce((sum, p) => sum + p.refunded, 0n),
    };
  }

  protected describe(request: HttpRequest): SimRequest {
    const body = request.body === null ? null : parseJson(request.body, Body);
    return {
      request,
      path: new URL(request.url).pathname,
      idempotencyKey: request.headers['cko-idempotency-key'] ?? null,
      token: body?.ok === true ? (body.value.source?.token ?? null) : null,
    };
  }

  /** Undocumented upstream (docs/providers/checkout.md §6); the simulator refuses it as invalid. */
  protected keyConflict(): HttpResponse {
    return simReply(422, { error_type: 'request_invalid', error_codes: ['idempotency_key_reused'] });
  }

  /** Only 2xx responses are cached (docs/providers/checkout.md §6): a retry after a 4xx re-executes. */
  protected override readonly replaysOnlySuccess = true;

  protected route({ request, path, token }: SimRequest): HttpResponse {
    const parsed = request.body === null ? null : parseJson(request.body, Body);
    if (parsed !== null && !parsed.ok)
      return simReply(422, { error_type: 'request_invalid', error_codes: ['body_invalid'] });
    const body: Body = parsed?.value ?? {};
    const [resource, id, action] = path.split('/').filter(Boolean); // payments, id?, action?
    if (resource !== 'payments') return notFound();
    if (id === undefined) return request.method === 'POST' ? this.#create(body, token) : notFound();
    const p = this.#payments.get(id);
    if (p === undefined) return notFound();
    if (request.method === 'GET' && action === undefined) return simReply(200, view(p));
    if (request.method === 'GET' && action === 'actions') return simReply(200, p.actions.map(actionView));
    if (request.method !== 'POST') return notFound();
    if (action === 'captures') return this.#capture(p, body);
    if (action === 'voids') return this.#void(p);
    if (action === 'refunds') return this.#refund(p, body);
    return notFound();
  }

  #create(body: Body, token: string | null): HttpResponse {
    const amount = minor(body.amount);
    const base = {
      id: this.nextId('pay_sim_'),
      currency: body.currency ?? 'USD',
      captured: 0n,
      refunded: 0n,
    };
    if (token === 'tok_sim_decline') {
      const p: SimPayment = { ...base, status: 'Declined', authorized: 0n, actions: [], redirect: null };
      this.#payments.set(p.id, p);
      return simReply(201, { ...view(p), approved: false, response_code: '20051' });
    }
    if (token === 'tok_sim_3ds') {
      const redirect = `https://sim.invalid/3ds/${base.id}`;
      const p: SimPayment = { ...base, status: 'Pending', authorized: 0n, actions: [], redirect };
      this.#payments.set(p.id, p);
      return simReply(202, view(p));
    }
    const auth: Action = { id: this.nextId('act_sim_'), type: 'Authorization', amount };
    const p: SimPayment = {
      ...base,
      status: 'Authorized',
      authorized: amount,
      actions: [auth],
      redirect: null,
    };
    if (body.capture === true) {
      p.status = 'Captured';
      p.captured = amount;
      p.actions.push({ id: this.nextId('act_sim_'), type: 'Capture', amount });
    }
    this.#payments.set(p.id, p);
    return simReply(201, { ...view(p), approved: true, response_code: '10000' });
  }

  #capture(p: SimPayment, body: Body): HttpResponse {
    if (p.status !== 'Authorized') return notAllowed();
    const amount = body.amount === undefined || body.amount === null ? p.authorized : minor(body.amount);
    if (amount <= 0n || amount > p.authorized) return invalidAmount();
    p.captured = amount;
    p.status = amount === p.authorized ? 'Captured' : 'Partially Captured';
    return this.#accepted(p, 'Capture', amount);
  }

  #void(p: SimPayment): HttpResponse {
    if (p.status !== 'Authorized') return notAllowed();
    p.status = 'Voided';
    return this.#accepted(p, 'Void', 0n);
  }

  #refund(p: SimPayment, body: Body): HttpResponse {
    if (p.captured === 0n) return notAllowed();
    const amount =
      body.amount === undefined || body.amount === null ? p.captured - p.refunded : minor(body.amount);
    if (amount <= 0n || p.refunded + amount > p.captured) return invalidAmount();
    p.refunded += amount;
    p.status = p.refunded === p.captured ? 'Refunded' : 'Partially Refunded';
    return this.#accepted(p, 'Refund', amount);
  }

  #accepted(p: SimPayment, type: Action['type'], amount: bigint): HttpResponse {
    const action: Action = { id: this.nextId('act_sim_'), type, amount };
    p.actions.push(action);
    return simReply(202, { action_id: action.id, reference: null });
  }
}

const notFound = (): HttpResponse => simReply(404, {});
const notAllowed = (): HttpResponse =>
  simReply(403, { error_type: 'action_not_allowed', error_codes: ['action_not_allowed'] });
const invalidAmount = (): HttpResponse =>
  simReply(422, { error_type: 'request_invalid', error_codes: ['amount_invalid'] });

const view = (p: SimPayment): Record<string, unknown> => ({
  id: p.id,
  status: p.status,
  amount: wire(p.authorized),
  currency: p.currency,
  balances: {
    total_authorized: wire(p.authorized),
    total_captured: wire(p.captured),
    total_refunded: wire(p.refunded),
  },
  ...(p.redirect === null ? {} : { _links: { redirect: { href: p.redirect } } }),
});

const actionView = (a: Action): Record<string, unknown> => ({
  id: a.id,
  type: a.type,
  amount: wire(a.amount),
  approved: true,
  response_code: '10000',
});
