import type { HttpRequest, HttpResponse } from '@payment/connector-kit';
import { minor, ProviderSimulator, simReply, wire, type SimRequest } from '../simulator.ts';

interface Intent {
  readonly id: string;
  readonly amount: bigint;
  readonly currency: string;
  status: string;
  capturable: bigint;
  received: bigint;
}
interface Refund {
  readonly id: string;
  readonly amount: bigint;
  readonly currency: string;
  readonly paymentIntent: string;
}

/**
 * Fake of the Stripe API subset we use. Behaviour is driven by `payment_method`, mirroring Stripe's
 * test PMs, plus the shared fault tokens (`../simulator.ts`):
 *   pm_card_visa                             approve (any unknown PM approves too)
 *   pm_card_chargeDeclinedInsufficientFunds  402 decline
 *   pm_card_authenticationRequired           requires_action (3DS)
 *   pm_sim_timeout_after_processing          processes, then the response is lost (ambiguous)
 *   pm_sim_unreachable                       connection refused (provably not sent)
 */
export class StripeSimulator extends ProviderSimulator {
  readonly #intents = new Map<string, Intent>();
  readonly #refunds = new Map<string, Refund>();

  /** Provider-side truth, so tests can prove we never charge, capture or refund more than we record. */
  ledger(): { intents: number; captured: bigint; refunded: bigint; statuses: string[] } {
    const intents = [...this.#intents.values()];
    return {
      intents: intents.length,
      captured: intents.reduce((sum, pi) => sum + pi.received, 0n),
      refunded: [...this.#refunds.values()].reduce((sum, r) => sum + r.amount, 0n),
      statuses: intents.map((pi) => pi.status),
    };
  }

  protected describe(request: HttpRequest): SimRequest {
    const params = new URLSearchParams(request.body ?? '');
    return {
      request,
      path: new URL(request.url).pathname,
      idempotencyKey: request.headers['idempotency-key'] ?? null,
      token: params.get('payment_method'),
    };
  }

  protected keyConflict(): HttpResponse {
    const message = 'Keys for idempotent requests can only be used with the same parameters';
    return simReply(400, { error: { type: 'idempotency_error', message } });
  }

  protected route({ request, path, token }: SimRequest): HttpResponse {
    const params = new URLSearchParams(request.body ?? '');
    const [, resource, id, action] = path.split('/').filter(Boolean); // v1, resource, id?, action?
    if (resource === 'payment_intents' && request.method === 'POST' && id === undefined)
      return this.#create(params, token);
    if (resource === 'payment_intents' && id !== undefined) {
      const pi = this.#intents.get(id);
      if (pi === undefined) return missing();
      if (request.method === 'GET') return simReply(200, view(pi));
      if (action === 'capture' && pi.status === 'requires_capture') {
        const amount = params.has('amount_to_capture') ? minor(params.get('amount_to_capture')) : pi.amount;
        Object.assign(pi, { status: 'succeeded', received: amount, capturable: 0n });
        return simReply(200, view(pi));
      }
      if (action === 'cancel' && pi.status === 'requires_capture') {
        Object.assign(pi, { status: 'canceled', capturable: 0n });
        return simReply(200, view(pi));
      }
      return simReply(400, {
        error: { type: 'invalid_request_error', code: 'payment_intent_unexpected_state' },
      });
    }
    if (resource === 'refunds' && request.method === 'POST') {
      const pi = this.#intents.get(params.get('payment_intent') ?? '');
      if (pi === undefined) return missing();
      const refund: Refund = {
        id: this.nextId('re_sim_'),
        amount: minor(params.get('amount')),
        currency: pi.currency,
        paymentIntent: pi.id,
      };
      this.#refunds.set(refund.id, refund);
      return simReply(200, refundView(refund));
    }
    if (resource === 'refunds' && id !== undefined) {
      const r = this.#refunds.get(id);
      return r === undefined ? missing() : simReply(200, refundView(r));
    }
    return simReply(404, { error: { type: 'invalid_request_error', code: 'unknown_route' } });
  }

  #create(params: URLSearchParams, pm: string | null): HttpResponse {
    const amount = minor(params.get('amount'));
    const pi: Intent = {
      id: this.nextId('pi_sim_'),
      amount,
      currency: params.get('currency') ?? 'usd',
      status: 'requires_payment_method',
      capturable: 0n,
      received: 0n,
    };
    this.#intents.set(pi.id, pi);
    if (pm === 'pm_card_chargeDeclinedInsufficientFunds') {
      return simReply(402, {
        error: {
          type: 'card_error',
          code: 'card_declined',
          decline_code: 'insufficient_funds',
          payment_intent: view(pi),
        },
      });
    }
    if (pm === 'pm_card_authenticationRequired') {
      pi.status = 'requires_action';
      return simReply(200, {
        ...view(pi),
        next_action: {
          type: 'redirect_to_url',
          redirect_to_url: { url: `https://sim.invalid/3ds/${pi.id}` },
        },
      });
    }
    Object.assign(
      pi,
      params.get('capture_method') === 'manual'
        ? { status: 'requires_capture', capturable: amount }
        : { status: 'succeeded', received: amount },
    );
    return simReply(200, view(pi));
  }
}

const missing = (): HttpResponse =>
  simReply(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });

const view = (pi: Intent): Record<string, unknown> => ({
  id: pi.id,
  object: 'payment_intent',
  amount: wire(pi.amount),
  currency: pi.currency,
  amount_capturable: wire(pi.capturable),
  amount_received: wire(pi.received),
  status: pi.status,
});

const refundView = (r: Refund): Record<string, unknown> => ({
  id: r.id,
  object: 'refund',
  amount: wire(r.amount),
  currency: r.currency,
  status: 'succeeded',
  payment_intent: r.paymentIntent,
});
