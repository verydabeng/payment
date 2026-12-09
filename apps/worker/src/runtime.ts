import {
  instant,
  memoizeByObject,
  parseAttemptId,
  parsePaymentId,
  parseProviderId,
  parseRefundId,
  type IdGenerator,
  type Instant,
  type ProviderId,
} from '@payment/core';
import {
  consoleLogger,
  DEFAULT_GUARD,
  FetchTransport,
  GuardedTransport,
  type GuardPolicy,
  type HttpRequest,
  type HttpTransport,
  type TransportResult,
} from '@payment/connector-kit';
import { CONNECTORS, createSimulators } from '@payment/connectors';
import { contextFromEnv, envString } from './config.ts';
import type { AccountResolver, Clock, Random } from '@payment/orchestrator';

export const clock: Clock = { now: (): Instant => must(instant(Date.now())) };

/** Uniform in [0, 1) from the platform CSPRNG (Math.random is banned repo-wide). */
export const random: Random = { next: () => (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32 };

export const ids: IdGenerator = {
  paymentId: () => must(parsePaymentId(`pay_${crypto.randomUUID()}`)),
  attemptId: () => must(parseAttemptId(crypto.randomUUID())),
  refundId: () => must(parseRefundId(`re_${crypto.randomUUID()}`)),
};

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`runtime invariant violated: ${JSON.stringify(r.error)}`);
  return r.value;
}

/** Real network, except `*.sim` hosts, which go to in-process simulators (keyless demos). */
export class RuntimeTransport implements HttpTransport {
  readonly #real = new FetchTransport();
  readonly #sims = createSimulators();

  send(request: HttpRequest, timeoutMs: number): Promise<TransportResult> {
    const host = URL.canParse(request.url) ? new URL(request.url).hostname : '';
    const sim = this.#sims.get(host);
    return sim === undefined ? this.#real.send(request, timeoutMs) : sim.send(request);
  }
}

/**
 * The provider transport for this isolate: circuit breaker and concurrency limit per provider host,
 * one `provider call` log line per call (the latency and error-rate metric). Shared by every payment
 * object in the isolate (keyed by env), so the breaker sees the isolate's whole traffic.
 */
export const transportFor = memoizeByObject(
  (env: object): HttpTransport =>
    new GuardedTransport(new RuntimeTransport(), guardFromEnv(env), Date.now, (o) => {
      consoleLogger.log(o.refused ? 'warn' : 'info', 'provider call', { ...o });
    }),
);

/** `PROVIDER_MAX_IN_FLIGHT` (optional): match the merchant's provider rate limit. Invalid → default. */
export function guardFromEnv(env: object): GuardPolicy {
  const raw = Number(envString(env, 'PROVIDER_MAX_IN_FLIGHT') ?? NaN);
  return Number.isInteger(raw) && raw > 0 ? { ...DEFAULT_GUARD, maxInFlight: raw } : DEFAULT_GUARD;
}

export function accountsFromEnv(env: object): AccountResolver {
  return { resolve: (_tenant, provider) => Promise.resolve(contextFor(env, provider)) };
}

function contextFor(env: object, provider: ProviderId) {
  const c = CONNECTORS.find((x) => x.id === provider);
  return c === undefined ? null : contextFromEnv(env, c);
}

export function routingFromEnv(raw: string): readonly ProviderId[] {
  return raw
    .split(',')
    .map((s) => parseProviderId(s.trim()))
    .flatMap((r) => (r.ok ? [r.value] : []));
}
