import { describe, expect, it } from 'vitest';
import { instant, parseTenantId, SecretValue } from '@payment/core';
import { createLogger } from '@payment/connector-kit';
import { CONNECTORS } from '@payment/connectors';
import { createGateway, staticTenants } from '@payment/gateway';
import { Orchestrator } from '@payment/orchestrator';
import { testDeps } from '@payment/orchestrator/testing';
import { issueApiKey } from '@payment/security';
import { accountsFromEnv, routingFromEnv, RuntimeTransport } from '../../worker/src/runtime.ts';
import { client, type Fetcher } from '../src/api.ts';
import { BEHAVIOURS, isBehaviour, PROVIDERS, SCENARIOS, token, type Step } from '../src/scenarios.ts';

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

/** The demo's world, in process: gateway → orchestrator → tenant-scoped simulators. No webhooks. */
async function world() {
  const env = {
    ROUTING: 'stripe,checkout,square',
    STRIPE_BASE_URL: 'https://api.stripe.sim',
    CHECKOUT_BASE_URL: 'https://api.checkout.sim',
    SQUARE_BASE_URL: 'https://connect.square.sim',
  };
  const pepper = new SecretValue('pepper');
  const key = await issueApiKey(pepper, must(parseTenantId('demo_scenarios')), 'test', ['payments']);
  const now = () => must(instant(Date.now()));
  const orchestrator = new Orchestrator(
    testDeps(
      {
        connectors: CONNECTORS,
        accounts: accountsFromEnv(env),
        transport: new RuntimeTransport(),
        routing: () => routingFromEnv(env.ROUTING),
      },
      { clock: { now } },
    ),
  );
  const handle = createGateway({
    payments: orchestrator,
    tenants: staticTenants({ pepper, apiKeys: [key.record], webhookSecrets: {}, now }),
    now,
    logger: createLogger(() => undefined),
    publicOrigin: null,
    maxInFlight: 16,
    timeline: () => Promise.resolve([]),
  });
  const fetcher: Fetcher = (path, init) => handle(new Request(`https://demo.test${path}`, init));
  return client(key.plaintext.reveal(), fetcher);
}

describe('demo scenarios, against the real gateway and simulators', () => {
  it.each(SCENARIOS.map((s) => [s.id, s] as const))('%s: the verdict holds', async (_id, scenario) => {
    const api = await world();
    const steps: Step[] = [];
    const out = await scenario.run(api, (s) => steps.push(s));
    expect(out.verdict, steps.map((s) => s.text).join('\n')).toMatchObject({ ok: true });
    expect(out.paymentId).not.toBeNull();
  });

  it('scenario ids are unique', () => {
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(SCENARIOS.length);
  });
});

/** Square's SCA happens client-side (Web Payments SDK); server-side it is a decline. */
const ACTION_OUTCOME: Readonly<Record<string, string>> = {
  stripe: 'requires_action',
  checkout: 'requires_action',
  square: 'declined',
};

describe('console cards', () => {
  /** What authorizing with only this card should end in. Square signals SCA as a decline. */
  const expected = (p: string, b: string): string | null =>
    ({
      approve: 'authorized',
      decline: 'declined',
      action: ACTION_OUTCOME[p] ?? null,
      unreachable: 'failed', // no provider left to try: the payment fails
      timeout_after_processing: 'authorized', // the same-key retry replays the processed result
      capture_timeout: 'authorized',
      refund_timeout: 'authorized',
      chaotic_webhooks: 'authorized',
    })[b] ?? null;

  it.each(PROVIDERS)('every card on %s does what its label says', async (p) => {
    const api = await world();
    const behaviours = Object.keys(BEHAVIOURS).filter((b) => b !== 'skip');
    const results = await Promise.all(
      behaviours.map(async (b) => {
        const t = token(p, b === 'approve' ? 'approve' : isBehaviour(b) ? b : 'skip');
        const r = await api.create({
          amount: '5.00',
          capture_method: 'manual',
          payment_tokens: t === null ? {} : { [p]: t },
        });
        return [b, r.ok ? r.value.status : null] as const;
      }),
    );
    expect(Object.fromEntries(results)).toEqual(
      Object.fromEntries(behaviours.map((b) => [b, expected(p, b)])),
    );
    expect(token(p, 'skip')).toBeNull();
  });
});
