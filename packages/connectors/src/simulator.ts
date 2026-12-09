import type { HttpRequest, HttpResponse, HttpTransport, TransportResult } from '@payment/connector-kit';

/**
 * Fault tokens every simulator understands, whatever the provider's own token format
 * (`pm_sim_unreachable`, `tok_sim_unreachable`, `cnon:sim_unreachable`). Matched as a suffix.
 *
 * On the create request itself:
 *   ...sim_unreachable                 connection refused: provably never sent (safe to fail over)
 *   ...sim_timeout_after_processing    processed, then the response is lost: ambiguous
 * Profiles: the payment is approved, and the fault hits a later operation on it:
 *   ...sim_capture_timeout             the first capture is processed, then its response is lost
 *   ...sim_refund_timeout              the first refund is processed, then its response is lost
 *   ...sim_chaotic_webhooks            its webhooks arrive late, duplicated and out of order
 */
export const FAULT_UNREACHABLE = 'sim_unreachable';
export const FAULT_TIMEOUT_AFTER_PROCESSING = 'sim_timeout_after_processing';
export const PROFILE_CHAOTIC_WEBHOOKS = 'sim_chaotic_webhooks';
const opTimeout = (op: SimOp): string => `sim_${op}_timeout`;

/** What a request does, so the base class can apply fault profiles without knowing the provider's API. */
export type SimOp = 'create' | 'read' | 'capture' | 'void' | 'refund' | 'other';

/** What a simulator says about one request; the base class does idempotency, faults and events. */
export interface SimRequest {
  readonly request: HttpRequest;
  readonly path: string;
  /** The provider's idempotency key (header or body), scoped by the base class to the path. */
  readonly idempotencyKey: string | null;
  /** The payment token on a create request; fault tokens and profiles are read from it. */
  readonly token: string | null;
  readonly op: SimOp;
  /** The provider's payment reference the request acts on (null for a create). */
  readonly ref: string | null;
}

/** A webhook the simulator wants delivered. Signed at delivery time (Stripe signs a timestamp). */
export interface SimEvent {
  readonly id: string;
  readonly body: string;
  /** From the payment's profile: deliver late, duplicated and out of order. */
  readonly chaotic: boolean;
}

/**
 * Stateful, in-process fake of one provider API, for keyless end-to-end runs and demos; never for
 * production. Subclasses route requests in the provider's own format; this class gives every
 * simulator the same idempotency replay (same key replays the first response; same key with a
 * different body is refused), the same fault tokens, and an outbox of webhooks.
 *
 * Deterministic: the same requests at the same times always produce the same state, ids and events.
 * That is what lets a Durable Object persist a simulator as its request log and rebuild it by replay.
 */
export abstract class ProviderSimulator implements HttpTransport {
  /** Provider id: the last segment of the webhook URL this simulator delivers to. */
  abstract readonly provider: string;
  readonly #replies = new Map<string, { body: string; response: HttpResponse }>();
  readonly #profiles = new Map<string, string>();
  readonly #tripped = new Set<string>();
  #events: SimEvent[] = [];
  #seq = 0;
  #now = 0;

  /**
   * @param instance namespaces every id this simulator issues (`pi_sim_<instance>_1`). Real provider
   * refs are globally unique and our webhook index relies on it, so one simulator per tenant needs one.
   */
  constructor(private readonly instance = '') {}

  send(request: HttpRequest): Promise<TransportResult> {
    return Promise.resolve(this.handle(request, Date.now()));
  }

  /** Handle one request as of `nowMs` (epoch ms). Synchronous, so a replay is exact. */
  handle(request: HttpRequest, nowMs: number): TransportResult {
    this.#now = nowMs;
    return this.#handle(this.describe(request));
  }

  /** Take the webhooks produced since the last call. */
  drainEvents(): readonly SimEvent[] {
    const out = this.#events;
    this.#events = [];
    return out;
  }

  /** Signature headers for one delivery, in the provider's scheme. */
  abstract signWebhook(
    secret: string,
    url: string,
    body: string,
    nowMs: number,
  ): Promise<Record<string, string>>;

  /** Read the idempotency key, token, operation and payment ref, in the provider's own format. */
  protected abstract describe(request: HttpRequest): SimRequest;
  /** Handle a request that is not a replay. */
  protected abstract route(req: SimRequest): HttpResponse;
  /** The provider's answer to an idempotency key reused with a different body. */
  protected abstract keyConflict(): HttpResponse;

  /** The provider replays only 2xx responses under a key (Checkout.com); others replay every response (Stripe). */
  protected readonly replaysOnlySuccess: boolean = false;

  /** The simulated clock: the time of the request being handled. */
  protected now(): number {
    return this.#now;
  }

  /** A fresh id with the provider's prefix, unique within this simulator. */
  protected nextId(prefix: string): string {
    this.#seq += 1;
    return `${prefix}${this.instance === '' ? '' : `${this.instance}_`}${String(this.#seq)}`;
  }

  /** Call from a create: later operations on `ref` follow the profile in `token`. */
  protected remember(ref: string, token: string | null): void {
    if (token !== null) this.#profiles.set(ref, token);
  }

  /** Queue a webhook about payment `ref`; `body` gets the event id. */
  protected emit(ref: string, body: (eventId: string) => unknown): void {
    const id = this.nextId('evt_sim_');
    const chaotic = (this.#profiles.get(ref) ?? '').endsWith(PROFILE_CHAOTIC_WEBHOOKS);
    this.#events.push({ id, body: JSON.stringify(body(id)), chaotic });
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
    const ok = response.status >= 200 && response.status < 300;
    if (scoped !== null && (ok || !this.replaysOnlySuccess)) this.#replies.set(scoped, { body, response });
    if (token.endsWith(FAULT_TIMEOUT_AFTER_PROCESSING) || (ok && this.#tripsProfile(req)))
      return { kind: 'no_response', message: 'simulated timeout after processing' };
    return { kind: 'response', response };
  }

  /** The first `op` on a payment whose profile names `sim_<op>_timeout` loses its response, once. */
  #tripsProfile(req: SimRequest): boolean {
    if (req.ref === null) return false;
    const once = `${req.ref}:${req.op}`;
    if (!(this.#profiles.get(req.ref) ?? '').endsWith(opTimeout(req.op)) || this.#tripped.has(once))
      return false;
    this.#tripped.add(once);
    return true;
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

export const isoAt = (ms: number): string => new Date(ms).toISOString();
