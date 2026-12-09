import {
  instant,
  parseAttemptId,
  parsePaymentId,
  parseProviderId,
  parseRefundId,
  type IdGenerator,
  type Instant,
  type ProviderId,
} from '@payment/core';
import {
  DEFAULT_GUARD,
  FetchTransport,
  type GuardPolicy,
  type HttpRequest,
  type HttpTransport,
  type TransportResult,
} from '@payment/connector-kit';
import { CONNECTORS } from '@payment/connectors';
import { contextFromEnv, envString } from './config.ts';
import { inMemorySimRouter, parseSimCall, tenantScopedBase, type SimRouter } from './sim-routing.ts';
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

/** Real network, except `*.sim` hosts, which go to the tenant's simulators (keyless demos). */
export class RuntimeTransport implements HttpTransport {
  readonly #real = new FetchTransport();

  constructor(private readonly sims: SimRouter = inMemorySimRouter()) {}

  send(request: HttpRequest, timeoutMs: number): Promise<TransportResult> {
    const call = parseSimCall(request);
    return call === null ? this.#real.send(request, timeoutMs) : this.sims(call);
  }
}

/** Most tenant guards one isolate keeps; the oldest is dropped past it (a fresh guard starts closed). */
export const MAX_TENANT_GUARDS = 1_000;

/**
 * Circuit breaker and bulkhead per provider host, as GuardedTransport does, but simulated providers get
 * one guard set per tenant: a demo visitor making "their" Stripe unreachable trips only their breaker.
 * Real providers share one guard set, so the breaker sees the isolate's whole traffic to each host.
 */
export class TenantGuardedTransport implements HttpTransport {
  readonly #guards = new Map<string, HttpTransport>();

  constructor(private readonly make: () => HttpTransport) {}

  send(request: HttpRequest, timeoutMs: number): Promise<TransportResult> {
    const key = parseSimCall(request)?.tenant ?? '';
    let guard = this.#guards.get(key);
    if (guard === undefined) {
      guard = this.make();
      this.#guards.set(key, guard);
      const oldest = this.#guards.keys().next().value;
      if (this.#guards.size > MAX_TENANT_GUARDS && oldest !== undefined) this.#guards.delete(oldest);
    }
    return guard.send(request, timeoutMs);
  }
}

/** `PROVIDER_MAX_IN_FLIGHT` (optional): match the merchant's provider rate limit. Invalid → default. */
export function guardFromEnv(env: object): GuardPolicy {
  const raw = Number(envString(env, 'PROVIDER_MAX_IN_FLIGHT') ?? NaN);
  return Number.isInteger(raw) && raw > 0 ? { ...DEFAULT_GUARD, maxInFlight: raw } : DEFAULT_GUARD;
}

/** Provider accounts from env. Simulated providers get a tenant-scoped base URL (see sim-routing.ts). */
export function accountsFromEnv(env: object): AccountResolver {
  return {
    resolve: (tenant, provider) => {
      const ctx = contextFor(env, provider);
      return Promise.resolve(
        ctx === null ? null : { ...ctx, baseUrl: tenantScopedBase(ctx.baseUrl, tenant) },
      );
    },
  };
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
