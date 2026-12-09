import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_BODY_BYTES } from '../src/body.ts';
import type { PaymentService } from '../src/ports.ts';
import { instant, parseProviderId, parseTenantId, SecretValue, type Instant } from '@payment/core';
import { createLogger, hmacSha256Hex } from '@payment/connector-kit';
import { CONNECTORS, StripeSimulator } from '@payment/connectors';
import { Orchestrator } from '@payment/orchestrator';
import { testDeps } from '@payment/orchestrator/testing';
import { issueApiKey } from '@payment/security';
import { createGateway, staticTenants } from '@payment/gateway';

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

const NOW: Instant = must(instant(1_764_547_200_000));
const pepper = new SecretValue('test-pepper');
const whsec = new SecretValue('whsec_e2e');
let n = 0;
const uuid = (): string => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

async function world(wrap: (p: PaymentService) => PaymentService = (p) => p) {
  const t1 = await issueApiKey(pepper, must(parseTenantId('tenant_a')), 'test', ['payments']);
  const t2 = await issueApiKey(pepper, must(parseTenantId('tenant_b')), 'test', ['payments']);
  const logs: string[] = [];
  const orchestrator = new Orchestrator(
    testDeps(
      {
        connectors: CONNECTORS,
        accounts: {
          resolve: () =>
            Promise.resolve({
              baseUrl: 'https://api.stripe.sim',
              secrets: { secretKey: new SecretValue('sk_test_sim') },
              settings: {},
            }),
        },
        transport: new StripeSimulator(),
        routing: () => [must(parseProviderId('stripe'))],
      },
      { clock: { now: () => NOW } },
    ),
  );
  const handle = createGateway({
    payments: wrap(orchestrator),
    tenants: staticTenants({
      pepper,
      apiKeys: [t1.record, t2.record],
      webhookSecrets: { 'tenant_a:stripe': [whsec] },
      now: () => NOW,
    }),
    now: () => NOW,
    logger: createLogger((l) => logs.push(l)),
    publicOrigin: null,
    maxInFlight: 4,
    timeline: (id) => Promise.resolve([{ at: 0, kind: 'request', text: `timeline of ${id}`, detail: {} }]),
  });
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    opts: { key?: string | null; tenant?: 'a' | 'b' } = {},
  ) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${(opts.tenant === 'b' ? t2 : t1).plaintext.reveal()}`,
    };
    if (opts.key !== null) headers['idempotency-key'] = opts.key ?? `k-${uuid()}`;
    const res = await handle(
      new Request(`https://pay.test${path}`, {
        method,
        headers,
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : parse(text) };
  };
  return { handle, call, logs, apiKey: t1.plaintext.reveal() };
}

const parse = (text: string): unknown => JSON.parse(text);
/** Read a field from an untyped JSON body (tests only). */
const get = (obj: unknown, key: string): unknown =>
  typeof obj === 'object' && obj !== null ? Reflect.get(obj, key) : undefined;

const create = {
  amount: '10.50',
  currency: 'usd',
  capture_method: 'manual',
  reference: 'order-1',
  payment_tokens: { stripe: 'pm_card_visa' },
};

describe('gateway end to end (Stripe simulator)', () => {
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => {
    w = await world();
  });

  it("serves a payment's timeline to its tenant only", async () => {
    const created = await w.call('POST', '/v1/payments', create, { key: 'order-tl' });
    const id = String(get(created.body, 'id'));
    const mine = await w.call('GET', `/v1/payments/${id}/timeline`, undefined, { key: null });
    expect(mine).toMatchObject({
      status: 200,
      body: { object: 'list', data: [{ text: `timeline of ${id}` }] },
    });
    const theirs = await w.call('GET', `/v1/payments/${id}/timeline`, undefined, { key: null, tenant: 'b' });
    expect(theirs.status).toBe(404);
  });

  it('authorizes, captures partially, refunds, and reads back', async () => {
    const created = await w.call('POST', '/v1/payments', create, { key: 'order-1' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      status: 'authorized',
      iso20022_status: 'ACCP',
      amount: { value: '10.50', currency: 'USD' },
      provider: 'stripe',
    });
    const id = String(get(created.body, 'id'));
    const captured = await w.call('POST', `/v1/payments/${id}/capture`, { amount: '10.50' });
    expect(captured.body).toMatchObject({ status: 'captured', captured: { value: '10.50' } });
    const refunded = await w.call('POST', `/v1/payments/${id}/refunds`, { amount: '3.00' });
    expect(get(refunded.body, 'refunds')).toEqual([
      expect.objectContaining({ status: 'succeeded', amount: { value: '3.00', currency: 'USD' } }),
    ]);
    expect((await w.call('GET', `/v1/payments/${id}`)).body).toMatchObject({ status: 'captured' });
  });

  it('same Idempotency-Key replays; same key with a different body is 422', async () => {
    const a = await w.call('POST', '/v1/payments', create, { key: 'dup' });
    const b = await w.call('POST', '/v1/payments', create, { key: 'dup' });
    expect(get(b.body, 'id')).toBe(get(a.body, 'id'));
    const c = await w.call('POST', '/v1/payments', { ...create, amount: '99.00' }, { key: 'dup' });
    expect(c).toMatchObject({ status: 422, body: { error: { type: 'idempotency_mismatch' } } });
  });

  it('requires auth and an Idempotency-Key; hides other tenants’ payments', async () => {
    expect((await w.handle(new Request('https://pay.test/v1/payments', { method: 'POST' }))).status).toBe(
      401,
    );
    expect((await w.call('POST', '/v1/payments', create, { key: null })).status).toBe(400);
    const a = await w.call('POST', '/v1/payments', create);
    expect(
      (await w.call('GET', `/v1/payments/${String(get(a.body, 'id'))}`, undefined, { tenant: 'b' })).status,
    ).toBe(404);
  });

  it('a decline is a created payment with an ISO 8583 reason', async () => {
    const r = await w.call('POST', '/v1/payments', {
      ...create,
      payment_tokens: { stripe: 'pm_card_chargeDeclinedInsufficientFunds' },
    });
    expect(r).toMatchObject({
      status: 201,
      body: {
        status: 'declined',
        iso20022_status: 'RJCT',
        decline: { reason: 'insufficient_funds', iso8583: '51' },
      },
    });
  });

  it('a timeout after processing is recovered by retrying the same key: one charge, not two', async () => {
    const r = await w.call('POST', '/v1/payments', {
      ...create,
      payment_tokens: { stripe: 'pm_sim_timeout_after_processing' },
    });
    // try 1: processed, response lost (ambiguous) -> try 2, same Idempotency-Key -> Stripe replays the original
    expect(r.body).toMatchObject({ status: 'authorized', provider_reference: 'pi_sim_1' });
  });

  it('rejects money as a JSON number and invalid decimals', async () => {
    expect((await w.call('POST', '/v1/payments', { ...create, amount: 10.5 })).status).toBe(400);
    expect((await w.call('POST', '/v1/payments', { ...create, amount: '10.505' })).status).toBe(422);
  });

  it('bounds untrusted input: oversized bodies are 413, oversized fields are 400', async () => {
    const big = { ...create, reference: 'x'.repeat(MAX_BODY_BYTES) };
    expect((await w.call('POST', '/v1/payments', big)).status).toBe(413);
    // Streamed with no content-length: the cap still holds, and reading stops at the cap.
    const chunk = new TextEncoder().encode('x'.repeat(4096));
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1;
        c.enqueue(chunk);
      },
    });
    const streamed = await w.handle(
      new Request('https://pay.test/v1/payments', {
        method: 'POST',
        headers: { authorization: `Bearer ${w.apiKey}`, 'idempotency-key': 'k-stream' },
        body: stream,
        duplex: 'half',
      }),
    );
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(MAX_BODY_BYTES / chunk.length + 3);
    const tokens = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`p${String(i)}`, 'tok']));
    expect((await w.call('POST', '/v1/payments', { ...create, payment_tokens: tokens })).status).toBe(400);
    expect((await w.call('POST', '/v1/payments', { ...create, amount: '1'.repeat(25) })).status).toBe(400);
  });

  it('sheds load past maxInFlight with 429 + Retry-After; health stays up; capacity returns', async () => {
    const gate = { open: (): void => undefined };
    const opened = new Promise<void>((r) => {
      gate.open = r;
    });
    const slow = await world((p) => ({
      ...p,
      get: async (id) => {
        await opened;
        return p.get(id);
      },
    }));
    const read = () =>
      slow.handle(
        new Request('https://pay.test/v1/payments/pay_00000000000000000000000000', {
          headers: { authorization: `Bearer ${slow.apiKey}` },
        }),
      );
    const held = [read(), read(), read(), read()];
    const shed = await read();
    expect(shed.status).toBe(429);
    expect(shed.headers.get('retry-after')).toBe('1');
    expect((await slow.handle(new Request('https://pay.test/health'))).status).toBe(200);
    gate.open();
    await Promise.all(held);
    expect((await read()).status).not.toBe(429);
  });

  it('verifies and applies a signed Stripe webhook; rejects a bad signature', async () => {
    const created = await w.call('POST', '/v1/payments', create);
    const ref = String(get(created.body, 'provider_reference'));
    const t = Math.floor(NOW / 1000);
    const body = JSON.stringify({
      id: 'evt_e2e_1',
      type: 'payment_intent.succeeded',
      created: t,
      data: {
        object: {
          id: ref,
          object: 'payment_intent',
          status: 'succeeded',
          amount: 1050,
          amount_capturable: 0,
          amount_received: 1050,
          currency: 'usd',
        },
      },
    });
    const sig = await hmacSha256Hex(whsec.reveal(), `${String(t)}.${body}`);
    const post = (s: string) =>
      w.handle(
        new Request('https://pay.test/webhooks/tenant_a/stripe', {
          method: 'POST',
          headers: { 'stripe-signature': `t=${String(t)},v1=${s}` },
          body,
        }),
      );
    expect((await post('00')).status).toBe(400);
    const ok = await post(sig);
    expect(await ok.json()).toEqual({ received: true, result: 'applied' });
    expect((await w.call('GET', `/v1/payments/${String(get(created.body, 'id'))}`)).body).toMatchObject({
      status: 'captured',
    });
    expect(await (await post(sig)).json()).toEqual({ received: true, result: 'duplicate' });
  });

  it('never logs the API key', async () => {
    await w.call('POST', '/v1/payments', { ...create, payment_tokens: { stripe: 'pm_card_visa' } });
    expect(w.logs.join('\n')).not.toContain(w.apiKey);
  });
});
