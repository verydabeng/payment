import { describe, expect, it } from 'vitest';
import { instant, parseProviderId, SecretValue, type Instant } from '@payment/core';
import { createDemoSession, simWebhookSecret, workerTenants, type TenantKv } from '../src/demo-tenants.ts';
import { CHAOS_DELAY_MS, deliveryTimes, DELIVERY_DELAY_MS, retryDelayMs } from '../src/sim-delivery.ts';
import { parseSimCall, simInstance, tenantScopedBase } from '../src/sim-routing.ts';

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

const NOW: Instant = must(instant(1_764_547_200_000));
const pepper = new SecretValue('pepper');
const stripe = must(parseProviderId('stripe'));
const square = must(parseProviderId('square'));

function fakeKv(): TenantKv & { readonly ttls: number[] } {
  const data = new Map<string, string>();
  const ttls: number[] = [];
  return {
    ttls,
    get: (key) => Promise.resolve(data.get(key) ?? null),
    put: (key, value, options) => {
      data.set(key, value);
      ttls.push(options.expirationTtl);
      return Promise.resolve();
    },
  };
}

const directory = (kv: TenantKv, now: () => Instant = () => NOW) =>
  workerTenants({
    pepper,
    kv,
    staticKeys: [],
    staticWebhookSecrets: {},
    simulated: (p) => p === stripe,
    now,
  });

describe('demo sandboxes', () => {
  it('a session issues a working API key for a fresh tenant, stored with a TTL', async () => {
    const kv = fakeKv();
    const s = await createDemoSession(pepper, kv, NOW);
    if (s === null) throw new Error('no session');
    expect(s.tenant).toMatch(/^demo_[0-9a-f]{16}$/);
    expect(kv.ttls).toEqual([86_400, 86_400]);
    const tenants = directory(kv);
    expect(await tenants.authenticate(`Bearer ${s.apiKey.reveal()}`)).toBe(s.tenant);
    expect(await tenants.authenticate('Bearer pk_test_nope_nope')).toBeNull();
    expect(await tenants.webhookTenant(s.tenant)).toBe(s.tenant);
    expect(await tenants.webhookTenant('demo_unknown')).toBeNull();
  });

  it('the key stops working when the sandbox expires, even if KV still holds it', async () => {
    const kv = fakeKv();
    const s = await createDemoSession(pepper, kv, NOW);
    if (s === null) throw new Error('no session');
    const later = must(instant(NOW + 86_400_001));
    expect(await directory(kv, () => later).authenticate(`Bearer ${s.apiKey.reveal()}`)).toBeNull();
  });

  it('two sessions get different tenants', async () => {
    const kv = fakeKv();
    const [a, b] = await Promise.all([
      createDemoSession(pepper, kv, NOW),
      createDemoSession(pepper, kv, NOW),
    ]);
    expect(a?.tenant).not.toBe(b?.tenant);
  });

  it('the derived webhook secret is accepted for simulated providers only', async () => {
    const kv = fakeKv();
    const s = await createDemoSession(pepper, kv, NOW);
    if (s === null) throw new Error('no session');
    const tenants = directory(kv);
    const expected = await simWebhookSecret('pepper', s.tenant, 'stripe');
    expect((await tenants.webhookSecrets(s.tenant, stripe)).map((x) => x.reveal())).toEqual([expected]);
    expect(await tenants.webhookSecrets(s.tenant, square)).toEqual([]);
    expect(await simWebhookSecret('pepper', 'demo_other', 'stripe')).not.toBe(expected);
  });
});

describe('simulated provider routing', () => {
  it('scopes simulated base URLs by tenant and leaves real ones alone', () => {
    expect(tenantScopedBase('https://api.stripe.sim', 'demo_ab')).toBe('https://api.stripe.sim/t/demo_ab');
    expect(tenantScopedBase('https://api.stripe.com', 'demo_ab')).toBe('https://api.stripe.com');
  });

  it('takes the tenant back out of the URL before the simulator sees it', () => {
    const call = parseSimCall({
      method: 'POST',
      url: 'https://api.stripe.sim/t/demo_ab/v1/payment_intents?x=1',
      headers: {},
      body: null,
    });
    expect(call).toMatchObject({
      host: 'api.stripe.sim',
      tenant: 'demo_ab',
      request: { url: 'https://api.stripe.sim/v1/payment_intents?x=1' },
    });
    expect(
      parseSimCall({ method: 'GET', url: 'https://api.stripe.com/v1/x', headers: {}, body: null }),
    ).toBeNull();
  });

  it('simulator instances are short and URL-safe', () => {
    expect(simInstance('demo_0123456789abcdef')).toBe('0123456789abcdef');
    expect(simInstance('tenant-dev')).toBe('tenantdev');
  });
});

describe('simulated webhook delivery', () => {
  const event = (chaotic: boolean) => ({ id: 'evt_1', body: '{}', chaotic });

  it('sends a normal webhook once, shortly after the call', () => {
    expect(deliveryTimes(event(false), 1000)).toEqual([1000 + DELIVERY_DELAY_MS]);
  });

  it('sends a chaotic webhook twice, each copy at a random time in the chaos window', () => {
    const times = deliveryTimes(event(true), 1000, (min, max) => (min + max) / 2);
    expect(times).toHaveLength(2);
    for (const t of deliveryTimes(event(true), 1000)) {
      expect(t).toBeGreaterThanOrEqual(1000 + CHAOS_DELAY_MS.min);
      expect(t).toBeLessThanOrEqual(1000 + CHAOS_DELAY_MS.max);
    }
  });

  it('backs off failed deliveries up to a minute', () => {
    expect([0, 1, 2, 10].map(retryDelayMs)).toEqual([2_000, 4_000, 8_000, 60_000]);
  });
});
