/**
 * Stripe contract fixtures. Shapes follow docs/providers/stripe.md (from https://docs.stripe.com/api);
 * trimmed to the fields the connector reads. Replace with recorded sandbox responses when available.
 */
import { SecretValue } from '@payment/core';
import { hmacSha256Hex } from '@payment/connector-kit';
import { json, NOW_FOR_FIXTURES, runConnectorContract } from '@payment/connector-kit/testing';
import { connectorById } from '@payment/connectors';

const stripe = connectorById('stripe');
if (stripe === null) throw new Error('stripe connector not registered');

const pi = (status: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'pi_3Q',
  object: 'payment_intent',
  status,
  amount: 1050,
  amount_capturable: status === 'requires_capture' ? 1050 : 0,
  amount_received: status === 'succeeded' ? 1050 : 0,
  currency: 'usd',
  next_action: null,
  last_payment_error: null,
  ...extra,
});

const webhookSecret = new SecretValue('whsec_test_contract');
const ts = Math.floor(NOW_FOR_FIXTURES / 1000);
const eventBody = JSON.stringify({
  id: 'evt_1',
  type: 'payment_intent.amount_capturable_updated',
  created: ts,
  data: { object: pi('requires_capture') },
});
const signature = await hmacSha256Hex(webhookSecret.reveal(), `${String(ts)}.${eventBody}`);

runConnectorContract({
  connector: stripe,
  ctx: {
    baseUrl: 'https://api.stripe.test',
    secrets: { secretKey: new SecretValue('sk_test_contract_secret') },
    settings: {},
  },
  authorize: {
    approved: json(200, pi('requires_capture')),
    declined: {
      response: json(402, {
        error: {
          type: 'card_error',
          code: 'card_declined',
          decline_code: 'insufficient_funds',
          payment_intent: pi('requires_payment_method'),
        },
      }),
      reason: 'insufficient_funds',
    },
    actionRequired: json(
      200,
      pi('requires_action', {
        next_action: { type: 'redirect_to_url', redirect_to_url: { url: 'https://hooks.stripe.com/3ds' } },
      }),
    ),
    unauthorized: json(401, {
      error: { type: 'invalid_request_error', message: 'Invalid API Key provided: sk_test_****' },
    }),
    rateLimited: json(429, { error: { type: 'rate_limit_error' } }, { 'retry-after': '1' }),
    serverError: json(500, { error: { type: 'api_error' } }),
  },
  capture: { approved: json(200, pi('succeeded')), expectStatus: 'captured' },
  void: { approved: json(200, pi('canceled')), expectStatus: 'voided' },
  refund: {
    approved: json(200, {
      id: 're_1',
      object: 'refund',
      amount: 1050,
      currency: 'usd',
      status: 'succeeded',
      payment_intent: 'pi_3Q',
    }),
  },
  sync: { captured: json(200, pi('succeeded')) },
  webhook: {
    secret: webhookSecret,
    now: NOW_FOR_FIXTURES,
    valid: {
      headers: { 'stripe-signature': `t=${String(ts)},v1=${signature}` },
      rawBody: eventBody,
      url: 'https://pay.example/webhooks/stripe',
    },
    expectEventId: 'evt_1',
    expectStatus: 'authorized',
  },
});
