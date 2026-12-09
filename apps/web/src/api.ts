import * as z from 'zod/mini';

/**
 * The demo's client for the gateway API. Every response is parsed with a schema at this boundary,
 * the same rule the server follows for provider responses: nothing past here is `any`.
 */

const Amount = z.object({ value: z.string(), currency: z.string() });

export const PaymentView = z.object({
  id: z.string(),
  status: z.string(),
  provider: z.nullable(z.string()),
  provider_reference: z.nullable(z.string()),
  amount: Amount,
  authorized: Amount,
  captured: Amount,
  refunds: z.array(z.object({ id: z.string(), status: z.string(), amount: Amount })),
  decline: z.nullable(z.object({ reason: z.string() })),
  next_action: z.nullable(z.unknown()),
});
export type PaymentView = z.infer<typeof PaymentView>;

export const TimelineEntry = z.object({
  at: z.number(),
  kind: z.string(),
  text: z.string(),
  detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
export type TimelineEntry = z.infer<typeof TimelineEntry>;

const Timeline = z.object({ data: z.array(TimelineEntry) });
const ApiError = z.object({ error: z.object({ type: z.string(), message: z.string() }) });
const Session = z.object({ tenant: z.string(), api_key: z.string(), expires_at: z.string() });
export type Session = z.infer<typeof Session>;
const Config = z.object({ turnstile_site_key: z.nullable(z.string()), providers: z.array(z.string()) });
export type Config = z.infer<typeof Config>;

/** What a call returned: the parsed body, or the API's error. */
export type Result<T> =
  | { readonly ok: true; readonly status: number; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly type: string; readonly message: string };

/** `fetch`, or a stand-in (tests route requests to an in-process gateway). */
export type Fetcher = (path: string, init: RequestInit) => Promise<Response>;
export const browserFetch: Fetcher = (path, init) => fetch(path, init);

async function call<T>(
  schema: z.ZodMiniType<T>,
  path: string,
  init: { method: 'GET' | 'POST'; apiKey?: string; idempotencyKey?: string; body?: unknown },
  fetcher: Fetcher = browserFetch,
): Promise<Result<T>> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.apiKey !== undefined) headers['authorization'] = `Bearer ${init.apiKey}`;
  if (init.idempotencyKey !== undefined) headers['idempotency-key'] = init.idempotencyKey;
  const res = await fetcher(path, {
    method: init.method,
    headers,
    body: init.body === undefined ? null : JSON.stringify(init.body),
  });
  const body: unknown = await res.json().catch(() => null);
  if (res.ok) {
    const parsed = schema.safeParse(body);
    return parsed.success
      ? { ok: true, status: res.status, value: parsed.data }
      : { ok: false, status: res.status, type: 'unparseable', message: 'unexpected response shape' };
  }
  const err = ApiError.safeParse(body);
  return err.success
    ? { ok: false, status: res.status, type: err.data.error.type, message: err.data.error.message }
    : { ok: false, status: res.status, type: 'http', message: `HTTP ${String(res.status)}` };
}

export const fetchConfig = (fetcher?: Fetcher): Promise<Result<Config>> =>
  call(Config, '/demo/config', { method: 'GET' }, fetcher);

export const createSession = (turnstileToken: string | null, fetcher?: Fetcher): Promise<Result<Session>> =>
  call(
    Session,
    '/demo/session',
    { method: 'POST', body: turnstileToken === null ? {} : { turnstile_token: turnstileToken } },
    fetcher,
  );

/** A fresh idempotency key for each logical operation (retries of it reuse the same key). */
export const newKey = (label: string): string => `${label}-${crypto.randomUUID()}`;

export interface CreatePayment {
  readonly amount: string;
  readonly capture_method: 'manual' | 'automatic';
  readonly payment_tokens: Readonly<Record<string, string>>;
}

/** The API, bound to one sandbox's key. */
export interface Api {
  create(p: CreatePayment, key?: string): Promise<Result<PaymentView>>;
  get(id: string): Promise<Result<PaymentView>>;
  timeline(id: string): Promise<Result<readonly TimelineEntry[]>>;
  capture(id: string, amount: string | null, key?: string): Promise<Result<PaymentView>>;
  void(id: string, key?: string): Promise<Result<PaymentView>>;
  refund(id: string, amount: string | null, key?: string): Promise<Result<PaymentView>>;
}

export function client(apiKey: string, fetcher: Fetcher = browserFetch): Api {
  const path = (id: string, action = ''): string => `/v1/payments/${encodeURIComponent(id)}${action}`;
  const post = (url: string, key: string, body: unknown): Promise<Result<PaymentView>> =>
    call(PaymentView, url, { method: 'POST', apiKey, idempotencyKey: key, body }, fetcher);
  return {
    create: (p, key = newKey('pay')) =>
      post('/v1/payments', key, { ...p, currency: 'USD', reference: key.slice(0, 40) }),
    get: (id) => call(PaymentView, path(id), { method: 'GET', apiKey }, fetcher),
    async timeline(id) {
      const r = await call(Timeline, path(id, '/timeline'), { method: 'GET', apiKey }, fetcher);
      return r.ok ? { ...r, value: r.value.data } : r;
    },
    capture: (id, amount, key = newKey('cap')) =>
      post(path(id, '/capture'), key, amount === null ? {} : { amount }),
    void: (id, key = newKey('void')) => post(path(id, '/void'), key, {}),
    refund: (id, amount, key = newKey('ref')) =>
      post(path(id, '/refunds'), key, amount === null ? {} : { amount }),
  };
}
