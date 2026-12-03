import type { HttpRequest, HttpResponse, HttpTransport, TransportResult } from '@payment/connector-kit';

/**
 * A stateful, in-process fake of the Stripe API subset we use. For keyless end-to-end runs and demos;
 * never for production. Behaviour is driven by `payment_method`, mirroring Stripe's test PMs:
 *   pm_card_visa                             approve
 *   pm_card_chargeDeclinedInsufficientFunds  402 decline
 *   pm_card_authenticationRequired           requires_action (3DS)
 *   pm_sim_timeout_after_processing          processes, then the response is lost (ambiguous)
 *   pm_sim_unreachable                       connection refused (provably not sent)
 * Idempotency-Key replays the first response, like Stripe; reusing a key with different params is a 400.
 */
export class StripeSimulator implements HttpTransport {
  readonly #intents = new Map<string, Record<string, string | number | null>>();
  readonly #refunds = new Map<string, Record<string, string | number | null>>();
  readonly #replies = new Map<string, { body: string; response: HttpResponse }>();
  #seq = 0;

  send(request: HttpRequest): Promise<TransportResult> {
    return Promise.resolve(this.#handle(request));
  }

  /** Provider-side truth, so tests can prove we never charge, capture or refund more than we record. */
  ledger(): { intents: number; captured: bigint; refunded: bigint; statuses: string[] } {
    const minor = (v: string | number | null | undefined): bigint => BigInt(Number(v ?? 0));
    const intents = [...this.#intents.values()];
    return {
      intents: intents.length,
      captured: intents.reduce((sum, pi) => sum + minor(pi['amount_received']), 0n),
      refunded: [...this.#refunds.values()].reduce((sum, r) => sum + minor(r['amount']), 0n),
      statuses: intents.map((pi) => String(pi['status'])),
    };
  }

  #handle(req: HttpRequest): TransportResult {
    const path = new URL(req.url).pathname;
    const params = new URLSearchParams(req.body ?? '');
    const key = req.headers['idempotency-key'];
    const replay = key === undefined ? undefined : this.#replies.get(`${path}:${key}`);
    if (replay !== undefined) {
      if (replay.body !== (req.body ?? '')) {
        const message = 'Keys for idempotent requests can only be used with the same parameters';
        return { kind: 'response', response: reply(400, { error: { type: 'idempotency_error', message } }) };
      }
      const headers = { ...replay.response.headers, 'idempotent-replayed': 'true' };
      return { kind: 'response', response: { ...replay.response, headers } };
    }
    if (params.get('payment_method') === 'pm_sim_unreachable')
      return { kind: 'not_sent', message: 'simulated connection refused' };

    const response = this.#route(req.method, path, params);
    if (key !== undefined) this.#replies.set(`${path}:${key}`, { body: req.body ?? '', response });
    if (params.get('payment_method') === 'pm_sim_timeout_after_processing') {
      return { kind: 'no_response', message: 'simulated timeout after processing' };
    }
    return { kind: 'response', response };
  }

  #route(method: string, path: string, params: URLSearchParams): HttpResponse {
    const parts = path.split('/').filter(Boolean); // v1, resource, id?, action?
    const [, resource, id, action] = parts;
    if (resource === 'payment_intents' && method === 'POST' && id === undefined) return this.#create(params);
    if (resource === 'payment_intents' && id !== undefined) {
      const pi = this.#intents.get(id);
      if (pi === undefined)
        return reply(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
      if (method === 'GET') return reply(200, pi);
      if (action === 'capture' && pi['status'] === 'requires_capture') {
        const amount = Number(params.get('amount_to_capture') ?? pi['amount']);
        Object.assign(pi, { status: 'succeeded', amount_received: amount, amount_capturable: 0 });
        return reply(200, pi);
      }
      if (action === 'cancel' && pi['status'] === 'requires_capture') {
        Object.assign(pi, { status: 'canceled', amount_capturable: 0 });
        return reply(200, pi);
      }
      return reply(400, {
        error: { type: 'invalid_request_error', code: 'payment_intent_unexpected_state' },
      });
    }
    if (resource === 'refunds' && method === 'POST') {
      const piId = params.get('payment_intent') ?? '';
      const pi = this.#intents.get(piId);
      if (pi === undefined)
        return reply(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
      const refund = {
        id: `re_sim_${String(++this.#seq)}`,
        object: 'refund',
        amount: Number(params.get('amount')),
        currency: pi['currency'] ?? 'usd',
        status: 'succeeded',
        payment_intent: piId,
      };
      this.#refunds.set(refund.id, refund);
      return reply(200, refund);
    }
    if (resource === 'refunds' && id !== undefined) {
      const r = this.#refunds.get(id);
      return r === undefined ? reply(404, { error: { type: 'invalid_request_error' } }) : reply(200, r);
    }
    return reply(404, { error: { type: 'invalid_request_error', code: 'unknown_route' } });
  }

  #create(params: URLSearchParams): HttpResponse {
    const id = `pi_sim_${String(++this.#seq)}`;
    const amount = Number(params.get('amount'));
    const manual = params.get('capture_method') === 'manual';
    const pm = params.get('payment_method');
    const pi: Record<string, string | number | null> = {
      id,
      object: 'payment_intent',
      amount,
      currency: params.get('currency') ?? 'usd',
      amount_capturable: 0,
      amount_received: 0,
      status: 'requires_payment_method',
    };
    this.#intents.set(id, pi);
    if (pm === 'pm_card_chargeDeclinedInsufficientFunds') {
      return reply(402, {
        error: {
          type: 'card_error',
          code: 'card_declined',
          decline_code: 'insufficient_funds',
          payment_intent: pi,
        },
      });
    }
    if (pm === 'pm_card_authenticationRequired') {
      pi['status'] = 'requires_action';
      return reply(200, {
        ...pi,
        next_action: { type: 'redirect_to_url', redirect_to_url: { url: `https://sim.invalid/3ds/${id}` } },
      });
    }
    Object.assign(
      pi,
      manual
        ? { status: 'requires_capture', amount_capturable: amount }
        : { status: 'succeeded', amount_received: amount },
    );
    return reply(200, pi);
  }
}

const reply = (status: number, body: unknown): HttpResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
