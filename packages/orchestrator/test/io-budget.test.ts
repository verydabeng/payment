/**
 * I/O budget per operation: storage reads/writes and provider calls on the happy path. Throughput is
 * mostly round trips, so a change that adds one fails here, and the budget is raised only deliberately.
 */
import { describe, expect, it } from 'vitest';
import type { CanonicalEvent } from '@payment/core';
import { command, pid, setup, stripePI, stripeRefund, unwrap, usd } from './harness.ts';

const BUDGET = {
  authorize: { reads: 0, writes: 2, calls: 1 },
  capture: { reads: 1, writes: 2, calls: 1 },
  refund: { reads: 1, writes: 2, calls: 1 },
  void: { reads: 1, writes: 2, calls: 1 },
  webhook: { reads: 0, writes: 1, calls: 0 },
  duplicateWebhook: { reads: 0, writes: 0, calls: 0 },
  get: { reads: 1, writes: 0, calls: 0 },
};

async function measure(env: ReturnType<typeof setup>, op: () => Promise<unknown>) {
  const before = { ...env.store.io, calls: env.net.requests.length };
  await op();
  return {
    reads: env.store.io.reads - before.reads,
    writes: env.store.io.writes - before.writes,
    calls: env.net.requests.length - before.calls,
  };
}

const captured: CanonicalEvent = {
  provider: pid('stripe'),
  providerEventId: 'evt_1',
  occurredAt: null,
  payment: {
    providerRef: 'pi_1',
    status: 'captured',
    authorized: usd(1000n),
    captured: usd(1000n),
    refunded: null,
    version: null,
    action: null,
  },
  refund: null,
  resyncRef: null,
};

describe('I/O budget', () => {
  it('authorize, capture, refund, webhook, get stay within budget', async () => {
    const env = setup();
    const id = command().paymentId;
    env.net.script('stripe', stripePI('requires_capture'), stripePI('succeeded'), stripeRefund('re_1', 100n));
    expect(await measure(env, () => env.orchestrator.authorize(command()))).toEqual(BUDGET.authorize);
    expect(await measure(env, () => env.orchestrator.capture(id, null, 'c1'))).toEqual(BUDGET.capture);
    expect(await measure(env, () => env.orchestrator.refund(id, usd(100n), 'r1'))).toEqual(BUDGET.refund);
    expect(await measure(env, () => env.orchestrator.get(id))).toEqual(BUDGET.get);
  });

  it('void stays within budget', async () => {
    const env = setup();
    const id = command().paymentId;
    env.net.script('stripe', stripePI('requires_capture'), stripePI('canceled'));
    unwrap(await env.orchestrator.authorize(command()));
    expect(await measure(env, () => env.orchestrator.void(id, 'v1'))).toEqual(BUDGET.void);
  });

  it('a webhook is one write; a duplicate is none', async () => {
    const env = setup();
    env.net.script('stripe', stripePI('requires_capture'));
    unwrap(await env.orchestrator.authorize(command()));
    expect(await measure(env, () => env.orchestrator.applyEvent(captured))).toEqual(BUDGET.webhook);
    expect(await measure(env, () => env.orchestrator.applyEvent(captured))).toEqual(BUDGET.duplicateWebhook);
  });
});
