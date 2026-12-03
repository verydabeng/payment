// Load test for the payment API (k6). Fails (non-zero exit) when a threshold in ADR 0006 is missed.
//
//   BASE_URL=http://localhost:8788 API_KEY=... RATE=50 DURATION=30s k6 run tools/load/payments.k6.js
//
// Point it at a deployment whose STRIPE_BASE_URL is the in-process simulator (api.stripe.sim): the
// latency measured is then the gateway's own overhead, which is what the p99 target is about. Each
// iteration is one payment: create (manual capture), capture, read back.
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL ?? 'http://localhost:8788';
const API_KEY = __ENV.API_KEY ?? '';
const RATE = Number(__ENV.RATE ?? '50');
const P99_MS = Number(__ENV.P99_MS ?? '50');

export const options = {
  scenarios: {
    payments: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: __ENV.DURATION ?? '30s',
      preAllocatedVUs: Math.max(10, RATE),
      maxVUs: Math.max(50, RATE * 4),
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: [`p(99)<${String(P99_MS)}`],
    checks: ['rate>0.99'],
    // Load shedding must not be how we meet the latency target.
    'http_reqs{status:429}': ['count<1'],
  },
};

const headers = (key) => ({
  authorization: `Bearer ${API_KEY}`,
  'content-type': 'application/json',
  'idempotency-key': key,
});

export default function () {
  const id = `${String(__VU)}-${String(__ITER)}-${String(Date.now())}`;
  const created = http.post(
    `${BASE_URL}/v1/payments`,
    JSON.stringify({
      amount: '10.00',
      currency: 'usd',
      capture_method: 'manual',
      reference: `load-${id}`,
      payment_tokens: { stripe: 'pm_card_visa' },
    }),
    { headers: headers(`create-${id}`), tags: { name: 'create' } },
  );
  const paymentId = created.status === 201 ? created.json('id') : null;
  if (
    !check(created, {
      'create is 201 authorized': (r) => r.status === 201 && r.json('status') === 'authorized',
    })
  )
    return;
  const captured = http.post(`${BASE_URL}/v1/payments/${paymentId}/capture`, '{}', {
    headers: headers(`capture-${id}`),
    tags: { name: 'capture' },
  });
  check(captured, { 'capture is 200 captured': (r) => r.status === 200 && r.json('status') === 'captured' });
  const read = http.get(`${BASE_URL}/v1/payments/${paymentId}`, {
    headers: { authorization: `Bearer ${API_KEY}` },
    tags: { name: 'get' },
  });
  check(read, { 'get is 200': (r) => r.status === 200 });
}
