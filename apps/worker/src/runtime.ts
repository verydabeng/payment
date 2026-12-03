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
  FetchTransport,
  type HttpRequest,
  type HttpTransport,
  type TransportResult,
} from '@payment/connector-kit';
import { CONNECTORS, StripeSimulator } from '@payment/connectors';
import { contextFromEnv } from './config.ts';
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
  readonly #stripeSim = new StripeSimulator();

  send(request: HttpRequest, timeoutMs: number): Promise<TransportResult> {
    const host = URL.canParse(request.url) ? new URL(request.url).hostname : '';
    return host === 'api.stripe.sim' ? this.#stripeSim.send(request) : this.#real.send(request, timeoutMs);
  }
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
