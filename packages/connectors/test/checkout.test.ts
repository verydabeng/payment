import { describe, expect, it } from 'vitest';
import { parseCurrency, SecretValue } from '@payment/core';
import { hmacSha256Hex } from '@payment/connector-kit';
import { json, NOW_FOR_FIXTURES, ReplayTransport, runTestFlow } from '@payment/connector-kit/testing';
import { connectorById } from '@payment/connectors';

const c = connectorById('checkout');
const secret = new SecretValue('k');
const ctx = {
  baseUrl: 'https://x.test',
  secrets: { secretKey: new SecretValue('sk') },
  settings: { processingChannelId: 'pc_1' },
};

async function event(type: string, data: Record<string, unknown>) {
  if (c === null) throw new Error('not registered');
  const body = JSON.stringify({ id: `evt_${type}`, type, created_on: '2026-12-01T00:00:00Z', data });
  return c.webhooks.verify(
    { headers: { 'cko-signature': await hmacSha256Hex('k', body) }, rawBody: body, url: '' },
    [secret],
    NOW_FOR_FIXTURES,
  );
}

describe('checkout specifics', () => {
  it('capture events are deltas: they ask for a re-sync instead of carrying state', async () => {
    const r = await event('payment_captured', {
      id: 'pay_1',
      action_id: 'act_1',
      amount: 400,
      currency: 'USD',
    });
    expect(r).toMatchObject({ ok: true, value: { payment: null, refund: null, resyncRef: 'pay_1' } });
  });

  it('refund events carry the refund action', async () => {
    const r = await event('payment_refunded', {
      id: 'pay_1',
      action_id: 'act_r',
      amount: 300,
      currency: 'USD',
    });
    expect(r).toMatchObject({
      ok: true,
      value: { refund: { providerRefundRef: 'act_r', status: 'succeeded' }, resyncRef: null },
    });
  });

  it('30xxx response codes are hard declines; 4xxxx are risk blocks', async () => {
    if (c === null) throw new Error('not registered');
    const input = (await import('@payment/connector-kit/testing')).sampleAuthorizeInput();
    const hard = await runTestFlow(
      c.flows.authorize,
      input,
      ctx,
      new ReplayTransport().reply(
        json(201, { id: 'p', status: 'Declined', approved: false, response_code: '30004' }),
      ),
    );
    expect(hard).toMatchObject({ kind: 'declined', reason: 'fraud_suspected', declineKind: 'hard' });
    const risk = await runTestFlow(
      c.flows.authorize,
      input,
      ctx,
      new ReplayTransport().reply(
        json(201, { id: 'p', status: 'Declined', approved: false, response_code: '40101' }),
      ),
    );
    expect(risk).toMatchObject({ kind: 'declined', reason: 'fraud_suspected', declineKind: 'hard' });
  });

  it('refund sync reads the refund action from the payment actions list', async () => {
    if (c === null) throw new Error('not registered');
    const usd = parseCurrency('USD');
    if (!usd.ok) throw new Error('usd');
    const t = new ReplayTransport().reply(
      json(200, [
        { id: 'act_a', type: 'Authorization', amount: 1000, approved: true },
        { id: 'act_r', type: 'Refund', amount: 300, approved: true },
      ]),
    );
    const o = await runTestFlow(
      c.flows.refundSync,
      { providerRefundRef: 'act_r', providerPaymentRef: 'pay_1', currency: usd.value },
      ctx,
      t,
    );
    expect(t.requests[0]?.url).toBe('https://x.test/payments/pay_1/actions');
    expect(o).toMatchObject({ kind: 'success', value: { status: 'succeeded' } });
    if (o.kind === 'success') expect(o.value.refundAmount.minor).toBe(300n);
  });

  it('authorize requires the processing channel setting', () => {
    if (c === null) throw new Error('not registered');
    return import('@payment/connector-kit/testing').then(({ sampleAuthorizeInput }) => {
      expect(c.flows.authorize.build(sampleAuthorizeInput(), { ...ctx, settings: {} })).toMatchObject({
        ok: false,
        error: { kind: 'missing_setting', name: 'processingChannelId' },
      });
    });
  });
});
