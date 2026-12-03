import { describe, expect, it } from 'vitest';
import { SecretValue } from '@payment/core';
import { hmacSha256Base64 } from '@payment/connector-kit';
import {
  json,
  NOW_FOR_FIXTURES,
  ReplayTransport,
  sampleAuthorizeInput,
  runTestFlow,
} from '@payment/connector-kit/testing';
import { connectorById } from '@payment/connectors';

const c = connectorById('square');
const ctx = {
  baseUrl: 'https://sq.test',
  secrets: { accessToken: new SecretValue('t') },
  settings: { locationId: 'L1' },
};

describe('square specifics', () => {
  it('puts the idempotency key in the body and never partially captures', () => {
    if (c === null) throw new Error('not registered');
    const req = c.flows.authorize.build(sampleAuthorizeInput('cnon:card-nonce-ok'), ctx);
    if (!req.ok) throw new Error('build failed');
    expect(req.value.body).toContain(`"idempotency_key":"${sampleAuthorizeInput().attemptId}"`);
    expect(req.value.body).toContain('"autocomplete":false');
    expect(c.capabilities.partialCapture).toBe(false);
  });

  it('a 400 INVALID_REQUEST_ERROR is a rejection, not a decline', async () => {
    if (c === null) throw new Error('not registered');
    const o = await runTestFlow(
      c.flows.authorize,
      sampleAuthorizeInput(),
      ctx,
      new ReplayTransport().reply(
        json(400, { errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'CARD_TOKEN_USED' }] }),
      ),
    );
    expect(o).toMatchObject({ kind: 'rejected', type: 'invalid_request', providerCode: 'CARD_TOKEN_USED' });
  });

  it('402 verification required maps to authentication_required', async () => {
    if (c === null) throw new Error('not registered');
    const o = await runTestFlow(
      c.flows.authorize,
      sampleAuthorizeInput(),
      ctx,
      new ReplayTransport().reply(
        json(402, {
          errors: [{ category: 'PAYMENT_METHOD_ERROR', code: 'CARD_DECLINED_VERIFICATION_REQUIRED' }],
        }),
      ),
    );
    expect(o).toMatchObject({ kind: 'declined', reason: 'authentication_required' });
  });

  it('webhook signature is bound to the notification URL', async () => {
    if (c === null) throw new Error('not registered');
    const key = new SecretValue('k');
    const body = JSON.stringify({
      event_id: 'e1',
      type: 'payment.updated',
      created_at: '2026-12-01T00:00:00Z',
      data: { type: 'payment', id: 'p', object: {} },
    });
    const sig = await hmacSha256Base64('k', 'https://a.example/hook' + body);
    const wrongUrl = await c.webhooks.verify(
      { headers: { 'x-square-hmacsha256-signature': sig }, rawBody: body, url: 'https://b.example/hook' },
      [key],
      NOW_FOR_FIXTURES,
    );
    expect(wrongUrl).toMatchObject({ ok: false, error: { kind: 'bad_signature' } });
  });
});
