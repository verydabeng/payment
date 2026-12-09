import type { HttpRequest, HttpResponse, HttpTransport, TransportResult } from '@payment/connector-kit';

/**
 * Fault tokens every simulator understands, whatever the provider's own token format
 * (`pm_sim_unreachable`, `tok_sim_unreachable`, `cnon:sim_unreachable`):
 *   ...sim_unreachable                 connection refused: provably never sent
 *   ...sim_timeout_after_processing    processed, then the response is lost: ambiguous
 */
export const FAULT_UNREACHABLE = 'sim_unreachable';
export const FAULT_TIMEOUT_AFTER_PROCESSING = 'sim_timeout_after_processing';

/** What a simulator needs to say about one request; the base class does idempotency and faults. */
export interface SimRequest {
  readonly request: HttpRequest;
  readonly path: string;
  /** The provider's idempotency key (header or body), scoped by the base class to the path. */
  readonly idempotencyKey: string | null;
  /** The payment token, when the request carries one; fault tokens are read from it. */
  readonly token: string | null;
}

/**
 * Stateful, in-process fake of one provider API, for keyless end-to-end runs and demos; never for
 * production. Subclasses route requests; this class gives every simulator the same idempotency
 * replay (like the real providers: same key replays the first response; same key with a different
 * body is refused) and the same fault tokens.
 */
export abstract class ProviderSimulator implements HttpTransport {
  readonly #replies = new Map<string, { body: string; response: HttpResponse }>();
  #seq = 0;

  send(request: HttpRequest): Promise<TransportResult> {
    return Promise.resolve(this.#handle(this.describe(request)));
  }

  /** Read the idempotency key and token from a request, in the provider's own format. */
  protected abstract describe(request: HttpRequest): SimRequest;
  /** Handle a request that is not a replay. */
  protected abstract route(req: SimRequest): HttpResponse;
  /** The provider's answer to an idempotency key reused with a different body. */
  protected abstract keyConflict(): HttpResponse;
  /** The provider replays only 2xx responses under a key (Checkout.com); others replay every response (Stripe). */
  protected readonly replaysOnlySuccess: boolean = false;

  /** A fresh id with the provider's prefix, unique within this simulator. */
  protected nextId(prefix: string): string {
    this.#seq += 1;
    return `${prefix}${String(this.#seq)}`;
  }

  #handle(req: SimRequest): TransportResult {
    const scoped = req.idempotencyKey === null ? null : `${req.path}:${req.idempotencyKey}`;
    const body = req.request.body ?? '';
    const replay = scoped === null ? undefined : this.#replies.get(scoped);
    if (replay !== undefined) {
      if (replay.body !== body) return { kind: 'response', response: this.keyConflict() };
      const headers = { ...replay.response.headers, 'idempotent-replayed': 'true' };
      return { kind: 'response', response: { ...replay.response, headers } };
    }
    const token = req.token ?? '';
    if (token.endsWith(FAULT_UNREACHABLE))
      return { kind: 'not_sent', message: 'simulated connection refused' };

    const response = this.route(req);
    if (scoped !== null && (!this.replaysOnlySuccess || (response.status >= 200 && response.status < 300)))
      this.#replies.set(scoped, { body, response });
    if (token.endsWith(FAULT_TIMEOUT_AFTER_PROCESSING))
      return { kind: 'no_response', message: 'simulated timeout after processing' };
    return { kind: 'response', response };
  }
}

export const simReply = (status: number, body: unknown): HttpResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** Wire amounts are JSON integers; the simulators keep them as bigint minor units. */
export const minor = (v: unknown): bigint =>
  typeof v === 'number' && Number.isSafeInteger(v)
    ? BigInt(v)
    : typeof v === 'string' && /^\d+$/.test(v)
      ? BigInt(v)
      : 0n;

/** bigint minor units back to a JSON number for the wire (simulated amounts stay far below 2^53). */
export const wire = (v: bigint): number => Number(v);
