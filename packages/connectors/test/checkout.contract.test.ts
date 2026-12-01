/**
 * Checkout.com contract fixtures. Shapes follow docs/providers/checkout.md (from
 * https://www.checkout.com/docs); trimmed to the fields the connector reads.
 */
import { SecretValue } from '@payment/core';
import { hmacSha256Hex } from '@payment/connector-kit';
import { json, NOW_FOR_FIXTURES, runConnectorContract } from '@payment/connector-kit/testing';
import { connectorById } from '@payment/connectors';

const checkout = connectorById('checkout');
if (checkout === null) throw new Error('checkout connector not registered');

const payment = (status: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'pay_mbabizu24mvu3mela5njyhpit4',
  status,
  approved: status !== 'Declined',
  amount: 1050,
  currency: 'USD',
  response_code: status === 'Declined' ? '20051' : '10000',
  ...extra,
});

const webhookSecret = new SecretValue('cko_sig_key_contract');
const eventBody = JSON.stringify({
  id: 'evt_az5sblvku4ge3dwpztvyizgcau',
  type: 'payment_approved',
  created_on: '2026-12-01T00:00:00Z',
  data: {
    id: 'pay_mbabizu24mvu3mela5njyhpit4',
    action_id: 'act_1',
    amount: 1050,
    currency: 'USD',
    response_code: '10000',
  },
});

runConnectorContract({
  connector: checkout,
  ctx: {
    baseUrl: 'https://prefix.api.sandbox.checkout.test',
    secrets: { secretKey: new SecretValue('sk_sbox_contract_secret') },
    settings: { processingChannelId: 'pc_contract' },
  },
  authorize: {
    approved: json(201, payment('Authorized')),
    declined: { response: json(201, payment('Declined')), reason: 'insufficient_funds' },
    actionRequired: json(202, {
      id: 'pay_mbabizu24mvu3mela5njyhpit4',
      status: 'Pending',
      _links: { redirect: { href: 'https://3ds.sandbox.checkout.test/challenge' } },
    }),
    unauthorized: { status: 401, headers: {}, body: '' },
    rateLimited: json(429, {}, { 'retry-after': '2' }),
    serverError: json(502, {}),
  },
  capture: { approved: json(202, { action_id: 'act_capture' }), expectStatus: 'capture_pending' },
  void: { approved: json(202, { action_id: 'act_void' }), expectStatus: 'void_pending' },
  refund: { approved: json(202, { action_id: 'act_refund' }) },
  sync: {
    captured: json(
      200,
      payment('Captured', { balances: { total_authorized: 1050, total_captured: 1050, total_refunded: 0 } }),
    ),
  },
  webhook: {
    secret: webhookSecret,
    now: NOW_FOR_FIXTURES,
    valid: {
      headers: { 'cko-signature': await hmacSha256Hex(webhookSecret.reveal(), eventBody) },
      rawBody: eventBody,
      url: 'https://pay.example/webhooks/checkout',
    },
    expectEventId: 'evt_az5sblvku4ge3dwpztvyizgcau',
    expectStatus: 'authorized',
  },
});
