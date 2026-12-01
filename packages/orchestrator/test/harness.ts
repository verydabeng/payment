import {
  instant,
  money,
  parseAttemptId,
  parseCurrency,
  parsePaymentId,
  parseProviderId,
  parseRefundId,
  parseTenantId,
  SecretValue,
  type Instant,
  type Money,
  type ProviderId,
  type Result,
} from '@payment/core';
import type { ConnectorContext, HttpRequest, HttpTransport, TransportResult } from '@payment/connector-kit';
import { json } from '@payment/connector-kit/testing';
import { CONNECTORS } from '@payment/connectors';
import { InMemoryPaymentStore, Orchestrator, type AuthorizeCommand } from '@payment/orchestrator';

export function unwrap<T, E>(r: Result<T, E>): T {
  if (!r.ok)
    throw new Error(
      `expected ok: ${JSON.stringify(r.error, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))}`,
    );
  return r.value;
}

export const pid = (s: string): ProviderId => unwrap(parseProviderId(s));
export const usd = (minor: bigint): Money => unwrap(money(minor, unwrap(parseCurrency('USD'))));

const HOSTS: Readonly<Record<string, string>> = {
  stripe: 'https://stripe.test',
  checkout: 'https://checkout.test',
  square: 'https://square.test',
};

/** Scripted network: per-provider queue of results; records every request. */
export class ScriptedNetwork implements HttpTransport {
  readonly requests: { provider: string; request: HttpRequest }[] = [];
  readonly #queues = new Map<string, TransportResult[]>();
  onSend: ((provider: string, request: HttpRequest) => void) | null = null;

  script(provider: string, ...results: TransportResult[]): this {
    this.#queues.set(provider, [...(this.#queues.get(provider) ?? []), ...results]);
    return this;
  }

  sent(provider: string): HttpRequest[] {
    return this.requests.filter((r) => r.provider === provider).map((r) => r.request);
  }

  send(request: HttpRequest): Promise<TransportResult> {
    const provider = Object.entries(HOSTS).find(([, host]) => request.url.startsWith(host))?.[0] ?? 'unknown';
    this.requests.push({ provider, request });
    this.onSend?.(provider, request);
    const next = this.#queues.get(provider)?.shift();
    return Promise.resolve(next ?? { kind: 'no_response', message: `nothing scripted for ${provider}` });
  }
}

export const reply = (status: number, body: unknown): TransportResult => ({
  kind: 'response',
  response: json(status, body),
});
export const timeout: TransportResult = { kind: 'no_response', message: 'timeout' };
export const refused: TransportResult = { kind: 'not_sent', message: 'connection refused' };

export const stripePI = (status: string, extra: Record<string, unknown> = {}): TransportResult =>
  reply(200, {
    id: 'pi_1',
    object: 'payment_intent',
    status,
    amount: 1000,
    amount_capturable: status === 'requires_capture' ? 1000 : 0,
    amount_received: status === 'succeeded' ? 1000 : 0,
    currency: 'usd',
    ...extra,
  });
export const squarePayment = (status: string): TransportResult =>
  reply(200, { payment: { id: 'sq_1', status, amount_money: { amount: 1000, currency: 'USD' } } });

let counter = 0;
const seq = (): string => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

export function setup(opts: { routing?: string[]; maxAttempts?: number } = {}) {
  const net = new ScriptedNetwork();
  const store = new InMemoryPaymentStore();
  let now: Instant = unwrap(instant(1_764_547_200_000));
  const ctxFor = (provider: string): ConnectorContext => ({
    baseUrl: HOSTS[provider] ?? '',
    secrets: { secretKey: new SecretValue('sk'), accessToken: new SecretValue('tok') },
    settings: { processingChannelId: 'pc_1', locationId: 'L1' },
  });
  const orchestrator = new Orchestrator({
    store,
    connectors: CONNECTORS,
    accounts: { resolve: (_tenant, provider) => Promise.resolve(ctxFor(provider)) },
    transport: net,
    clock: { now: () => now },
    ids: {
      paymentId: () => unwrap(parsePaymentId(`pay_${seq()}`)),
      attemptId: () => unwrap(parseAttemptId(seq())),
      refundId: () => unwrap(parseRefundId(`re_${seq()}`)),
    },
    retry: { maxAttempts: opts.maxAttempts ?? 2, baseDelayMs: 1, sleep: () => Promise.resolve() },
    routing: () => (opts.routing ?? ['stripe', 'square']).map(pid),
  });
  const tick = (ms = 1000): void => {
    now = unwrap(instant(now + ms));
  };
  return { net, store, orchestrator, tick };
}

export function command(overrides: Partial<AuthorizeCommand> = {}): AuthorizeCommand {
  return {
    paymentId: unwrap(parsePaymentId('pay_test')),
    tenantId: unwrap(parseTenantId('tenant_1')),
    amount: usd(1000n),
    captureMode: 'manual',
    merchantReference: 'order-1',
    tokens: { stripe: 'pm_card_visa', square: 'cnon:card-nonce-ok', checkout: 'tok_1' },
    returnUrl: null,
    requestHash: 'h1',
    ...overrides,
  };
}
