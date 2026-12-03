import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { CanonicalEvent } from '@payment/core';
import { GuardedTransport } from '@payment/connector-kit';
import { Orchestrator } from '../src/index.ts';
import {
  command,
  pid,
  refused,
  reply,
  setup,
  squarePayment,
  stripePI,
  timeout,
  unwrap,
  usd,
} from './harness.ts';

describe('authorize', () => {
  it('authorizes on the first provider', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', stripePI('requires_capture'));
    const p = unwrap(await orchestrator.authorize(command()));
    expect(p).toMatchObject({ status: 'authorized', provider: 'stripe', providerRef: 'pi_1' });
  });

  it('is idempotent per payment id; a different body with the same key is refused', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', stripePI('requires_capture'));
    unwrap(await orchestrator.authorize(command()));
    expect(unwrap(await orchestrator.authorize(command())).status).toBe('authorized');
    expect(await orchestrator.authorize(command({ requestHash: 'other' }))).toEqual({
      ok: false,
      error: { kind: 'idempotency_mismatch' },
    });
    expect(net.sent('stripe')).toHaveLength(1);
  });

  it('persists the pin and attempt id before the request leaves', async () => {
    const { net, store, orchestrator } = setup();
    net.script('stripe', stripePI('requires_capture'));
    let seenBeforeSend: unknown = null;
    net.onSend = () => {
      const rec = [...store.records.values()][0];
      seenBeforeSend = { provider: rec?.payment.provider, attempt: rec?.attempt?.id };
    };
    unwrap(await orchestrator.authorize(command()));
    const key = net.sent('stripe')[0]?.headers['idempotency-key'];
    expect(seenBeforeSend).toEqual({ provider: 'stripe', attempt: key });
  });

  it('retries the same attempt (same key) and succeeds', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', timeout, stripePI('requires_capture'));
    expect(unwrap(await orchestrator.authorize(command())).status).toBe('authorized');
    const keys = net.sent('stripe').map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('fails over when the provider provably did nothing (bad key / refused)', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', reply(401, { error: { type: 'invalid_request_error' } }));
    net.script('square', squarePayment('APPROVED'));
    expect(unwrap(await orchestrator.authorize(command()))).toMatchObject({
      status: 'authorized',
      provider: 'square',
    });
  });

  it('an open circuit is a safe failover: the sick provider is never called', async () => {
    const { net, deps } = setup();
    const guard = new GuardedTransport(net, { failureThreshold: 1, openMs: 60_000, maxInFlight: 8 }, () => 0);
    net.script('stripe', reply(503, {}));
    await guard.send({ method: 'GET', url: 'https://stripe.test/v1/x', headers: {}, body: null }, 100);
    net.script('square', squarePayment('APPROVED'));
    const orchestrator = new Orchestrator({ ...deps, transport: guard });
    expect(unwrap(await orchestrator.authorize(command())).provider).toBe('square');
    expect(net.sent('stripe')).toHaveLength(1); // only the request that opened the circuit
  });

  it('fails over after retries are exhausted on connection refused', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', refused, refused);
    net.script('square', squarePayment('APPROVED'));
    expect(unwrap(await orchestrator.authorize(command())).provider).toBe('square');
  });

  it('NEVER fails over after an ambiguous outcome; the payment goes to unknown', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', timeout, reply(500, {}));
    const p = unwrap(await orchestrator.authorize(command()));
    expect(p).toMatchObject({ status: 'unknown', provider: 'stripe' });
    expect(net.sent('square')).toHaveLength(0);
  });

  it('an ambiguous try taints a later "definitely not executed" result', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', timeout, refused);
    expect(unwrap(await orchestrator.authorize(command())).status).toBe('unknown');
    expect(net.sent('square')).toHaveLength(0);
  });

  it('a decline is final: no failover', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', reply(402, { error: { type: 'card_error', decline_code: 'insufficient_funds' } }));
    expect(unwrap(await orchestrator.authorize(command()))).toMatchObject({
      status: 'declined',
      declineReason: 'insufficient_funds',
    });
    expect(net.sent('square')).toHaveLength(0);
  });

  it('only routes to providers we hold a token for', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', refused, refused);
    const p = unwrap(await orchestrator.authorize(command({ tokens: { stripe: 'pm_card_visa' } })));
    expect(p.status).toBe('failed');
    expect(net.sent('square')).toHaveLength(0);
  });

  it('property: after any ambiguous answer, no other provider is ever called', async () => {
    const answer = fc.constantFrom(
      timeout,
      refused,
      reply(500, {}),
      reply(429, {}),
      reply(401, {}),
      stripePI('requires_capture'),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(answer, { minLength: 1, maxLength: 4 }), async (answers) => {
        const { net, orchestrator, tick } = setup({ maxAttempts: 2 });
        net.script('stripe', ...answers);
        net.script('square', squarePayment('APPROVED'));
        await orchestrator.authorize(command());
        // Recovery keeps going after the request: the rule must hold across alarm runs too.
        await answers.reduce(async (prev) => {
          await prev;
          tick(60_000);
          await orchestrator.reconcile(command().paymentId);
        }, Promise.resolve());
        const stripeAnswers = answers.slice(0, net.sent('stripe').length);
        const ambiguous = stripeAnswers.some(
          (a) => a.kind === 'no_response' || (a.kind === 'response' && a.response.status >= 500),
        );
        if (ambiguous) expect(net.sent('square')).toHaveLength(0);
      }),
    );
  });
});

describe('reconciliation', () => {
  it('resolves unknown by replaying the same attempt', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', timeout, timeout);
    const p = unwrap(await orchestrator.authorize(command()));
    expect(p.status).toBe('unknown');
    net.script('stripe', stripePI('requires_capture'));
    expect(unwrap(await orchestrator.reconcile(p.id)).status).toBe('authorized');
    const keys = new Set(net.sent('stripe').map((r) => r.headers['idempotency-key']));
    expect(keys.size).toBe(1);
  });

  it('syncs an async capture to its final state (Checkout.com delta webhook -> resync)', async () => {
    const { net, orchestrator } = setup({ routing: ['checkout'] });
    net.script(
      'checkout',
      reply(201, { id: 'pay_c', status: 'Authorized', approved: true, amount: 1000, currency: 'USD' }),
    );
    const p = unwrap(await orchestrator.authorize(command()));
    net.script('checkout', reply(202, { action_id: 'act_1' }));
    expect(unwrap(await orchestrator.capture(p.id, usd(400n), 'cap-1')).status).toBe('capture_pending');
    net.script(
      'checkout',
      reply(200, {
        id: 'pay_c',
        status: 'Partially Captured',
        amount: 1000,
        currency: 'USD',
        balances: { total_authorized: 1000, total_captured: 400, total_refunded: 0 },
      }),
    );
    const event: CanonicalEvent = {
      provider: pid('checkout'),
      providerEventId: 'evt_1',
      occurredAt: null,
      payment: null,
      refund: null,
      resyncRef: 'pay_c',
    };
    expect(unwrap(await orchestrator.applyEvent(event))).toBe('applied');
    expect(unwrap(await orchestrator.reconcile(p.id))).toMatchObject({ status: 'partially_captured' });
    const after = unwrap(await orchestrator.reconcile(p.id));
    expect(after.captured.minor).toBe(400n);
  });
});

describe('capture, void, refund', () => {
  async function authorized() {
    const env = setup();
    env.net.script('stripe', stripePI('requires_capture'));
    const p = unwrap(await env.orchestrator.authorize(command()));
    return { ...env, p };
  }

  it('captures once per idempotency key', async () => {
    const { net, orchestrator, p } = await authorized();
    net.script('stripe', stripePI('succeeded'));
    expect(unwrap(await orchestrator.capture(p.id, null, 'k1')).status).toBe('captured');
    expect(unwrap(await orchestrator.capture(p.id, null, 'k1')).status).toBe('captured');
    expect(net.sent('stripe').filter((r) => r.url.endsWith('/capture'))).toHaveLength(1);
  });

  it('refunds count pending amounts so two refunds cannot exceed the capture', async () => {
    const { net, orchestrator, p } = await authorized();
    net.script('stripe', stripePI('succeeded'));
    unwrap(await orchestrator.capture(p.id, null, 'k1'));
    net.script('stripe', timeout, timeout); // first refund: outcome unknown, amount stays reserved
    const first = unwrap(await orchestrator.refund(p.id, usd(600n), 'r1'));
    expect(first.refunds[0]?.status).toBe('pending');
    const second = await orchestrator.refund(p.id, usd(600n), 'r2');
    expect(second).toMatchObject({
      ok: false,
      error: { kind: 'payment', error: { kind: 'exceeds_available' } },
    });
  });

  it('a resumed refund resends the same provider key', async () => {
    const { net, orchestrator, p } = await authorized();
    net.script('stripe', stripePI('succeeded'));
    unwrap(await orchestrator.capture(p.id, null, 'k1'));
    net.script('stripe', timeout, timeout);
    unwrap(await orchestrator.refund(p.id, usd(300n), 'r1'));
    net.script(
      'stripe',
      reply(200, {
        id: 're_1',
        object: 'refund',
        amount: 300,
        currency: 'usd',
        status: 'succeeded',
        payment_intent: 'pi_1',
      }),
    );
    const done = unwrap(await orchestrator.refund(p.id, usd(300n), 'r1'));
    expect(done.refunds).toHaveLength(1);
    expect(done.refunds[0]?.status).toBe('succeeded');
    const keys = new Set(
      net
        .sent('stripe')
        .filter((r) => r.url.endsWith('/v1/refunds'))
        .map((r) => r.headers['idempotency-key']),
    );
    expect(keys.size).toBe(1);
  });

  it('voids an authorisation', async () => {
    const { net, orchestrator, p } = await authorized();
    net.script('stripe', stripePI('canceled'));
    expect(unwrap(await orchestrator.void(p.id, 'v1')).status).toBe('voided');
  });
});

describe('webhooks', () => {
  it('applies snapshots monotonically and dedupes by event id', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', stripePI('requires_capture'));
    const p = unwrap(await orchestrator.authorize(command()));
    const snap = (status: 'captured' | 'authorized') => ({
      providerRef: 'pi_1',
      status,
      authorized: usd(1000n),
      captured: status === 'captured' ? usd(1000n) : null,
      refunded: null,
      version: null,
      action: null,
    });
    const ev = (id: string, status: 'captured' | 'authorized'): CanonicalEvent => ({
      provider: pid('stripe'),
      providerEventId: id,
      occurredAt: null,
      payment: snap(status),
      refund: null,
      resyncRef: null,
    });
    expect(unwrap(await orchestrator.applyEvent(ev('e2', 'captured')))).toBe('applied');
    expect(unwrap(await orchestrator.applyEvent(ev('e1', 'authorized')))).toBe('ignored');
    expect(unwrap(await orchestrator.applyEvent(ev('e2', 'captured')))).toBe('duplicate');
    const rec = unwrap(await orchestrator.reconcile(p.id));
    expect(rec.status).toBe('captured');
  });

  it('an event for a payment we do not know yet is not marked seen (provider retries it)', async () => {
    const { orchestrator } = setup();
    const ev: CanonicalEvent = {
      provider: pid('stripe'),
      providerEventId: 'e9',
      occurredAt: null,
      payment: null,
      refund: null,
      resyncRef: 'pi_unknown',
    };
    expect(await orchestrator.applyEvent(ev)).toEqual({ ok: false, error: { kind: 'not_found' } });
    expect(await orchestrator.applyEvent(ev)).toEqual({ ok: false, error: { kind: 'not_found' } });
  });
});
