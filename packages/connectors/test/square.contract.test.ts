/**
 * Square contract fixtures. Shapes follow docs/providers/square.md (from
 * https://developer.squareup.com/reference/square); trimmed to the fields the connector reads.
 */
import { SecretValue } from '@payment/core';
import { hmacSha256Base64 } from '@payment/connector-kit';
import { json, NOW_FOR_FIXTURES, runConnectorContract } from '@payment/connector-kit/testing';
import { connectorById } from '@payment/connectors';

const square = connectorById('square');
if (square === null) throw new Error('square connector not registered');

const payment = (status: string): Record<string, unknown> => ({
  payment: {
    id: 'KkAkhdMsgzn59SM8A89WgKwekxLZY',
    status,
    amount_money: { amount: 1050, currency: 'USD' },
    approved_money: { amount: 1050, currency: 'USD' },
  },
});
const error = (status: number, category: string, code: string) =>
  json(status, { errors: [{ category, code, detail: 'x' }] });

const signatureKey = new SecretValue('square_sig_key_contract');
const url = 'https://pay.example/webhooks/square';
const eventBody = JSON.stringify({
  merchant_id: 'M1',
  type: 'payment.updated',
  event_id: '6a8f5f28-54a1-4eb0-a98a-3111513fd4fc',
  created_at: '2026-12-01T00:00:00Z',
  data: { type: 'payment', id: 'KkAkhdMsgzn59SM8A89WgKwekxLZY', object: payment('APPROVED') },
});

runConnectorContract({
  connector: square,
  ctx: {
    baseUrl: 'https://connect.squareupsandbox.test',
    secrets: { accessToken: new SecretValue('EAAAl_contract_secret') },
    settings: { locationId: 'L1' },
  },
  authorize: {
    approved: json(200, payment('APPROVED')),
    declined: {
      response: error(400, 'PAYMENT_METHOD_ERROR', 'INSUFFICIENT_FUNDS'),
      reason: 'insufficient_funds',
    },
    actionRequired: null, // SCA happens client-side (Web Payments SDK)
    unauthorized: error(401, 'AUTHENTICATION_ERROR', 'UNAUTHORIZED'),
    rateLimited: error(429, 'RATE_LIMIT_ERROR', 'RATE_LIMITED'),
    serverError: error(500, 'API_ERROR', 'INTERNAL_SERVER_ERROR'),
  },
  capture: { approved: json(200, payment('COMPLETED')), expectStatus: 'captured' },
  void: { approved: json(200, payment('CANCELED')), expectStatus: 'voided' },
  refund: {
    approved: json(200, {
      refund: {
        id: 'R1',
        status: 'PENDING',
        amount_money: { amount: 1050, currency: 'USD' },
        payment_id: 'KkAkhdMsgzn59SM8A89WgKwekxLZY',
      },
    }),
  },
  sync: { captured: json(200, payment('COMPLETED')) },
  webhook: {
    secret: signatureKey,
    now: NOW_FOR_FIXTURES,
    valid: {
      headers: {
        'x-square-hmacsha256-signature': await hmacSha256Base64(signatureKey.reveal(), url + eventBody),
      },
      rawBody: eventBody,
      url,
    },
    expectEventId: '6a8f5f28-54a1-4eb0-a98a-3111513fd4fc',
    expectStatus: 'authorized',
  },
});
