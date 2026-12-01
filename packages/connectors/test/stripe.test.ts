import { describe, expect, it } from 'vitest';
import { SecretValue } from '@payment/core';
import { hmacSha256Hex } from '@payment/connector-kit';
import { NOW_FOR_FIXTURES, sampleAuthorizeInput } from '@payment/connector-kit/testing';
import { STRIPE_VERSION } from '../src/stripe/index.ts';
import { connectorById } from '@payment/connectors';

const stripe = connectorById('stripe');

describe('stripe specifics', () => {
  it('rejects a webhook older than 5 minutes even with a valid signature', async () => {
    if (stripe === null) throw new Error('not registered');
    const secret = new SecretValue('whsec_x');
    const t = Math.floor(NOW_FOR_FIXTURES / 1000) - 301;
    const body = JSON.stringify({
      id: 'evt_old',
      type: 'payment_intent.succeeded',
      created: t,
      data: { object: {} },
    });
    const sig = await hmacSha256Hex(secret.reveal(), `${String(t)}.${body}`);
    const r = await stripe.webhooks.verify(
      { headers: { 'stripe-signature': `t=${String(t)},v1=${sig}` }, rawBody: body, url: '' },
      [secret],
      NOW_FOR_FIXTURES,
    );
    expect(r).toMatchObject({ ok: false, error: { kind: 'stale_timestamp' } });
  });

  it('form-encodes nested metadata, lowercases currency, pins the API version', () => {
    if (stripe === null) throw new Error('not registered');
    const req = stripe.flows.authorize.build(sampleAuthorizeInput('pm_card_visa'), {
      baseUrl: 'https://api.stripe.test',
      secrets: { secretKey: new SecretValue('sk_test_x') },
      settings: {},
    });
    if (!req.ok) throw new Error('build failed');
    const body = new URLSearchParams(req.value.body ?? '');
    expect(body.get('currency')).toBe('usd');
    expect(body.get('amount')).toBe('1050');
    expect(body.get('capture_method')).toBe('manual');
    expect(body.get('metadata[attempt_id]')).toBe(sampleAuthorizeInput().attemptId);
    expect(req.value.headers['stripe-version']).toBe(STRIPE_VERSION);
  });
});
