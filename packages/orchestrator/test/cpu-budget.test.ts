/**
 * CPU budget per payment flow (authorize, capture, refund, webhook, read), in process with a scripted
 * provider. Workers bill and throttle on CPU time, so this is the gateway's own overhead per payment.
 * The ceiling is ~30x the measured median so CI noise can't fail it, while an accidental O(n²), a
 * per-call schema compile or a re-import of keys does. Raise it only deliberately (ADR 0006).
 */
import { describe, expect, it } from 'vitest';
import type { CanonicalEvent } from '@payment/core';
import { command, pid, setup, stripePI, stripeRefund, unwrap, usd } from './harness.ts';

/** Median CPU per full flow, in ms. Measured 0.033 ms (p90 0.053) on an M-series laptop, 2026-12. */
const FLOW_BUDGET_MS = 1;
const FLOWS = 300;

const captured: CanonicalEvent = {
  provider: pid('stripe'),
  providerEventId: 'evt_cpu',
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

async function flow(): Promise<number> {
  const env = setup();
  const id = command().paymentId;
  env.net.script('stripe', stripePI('requires_capture'), stripePI('succeeded'), stripeRefund('re_1', 100n));
  const start = performance.now();
  unwrap(await env.orchestrator.authorize(command()));
  unwrap(await env.orchestrator.capture(id, null, 'c1'));
  unwrap(await env.orchestrator.refund(id, usd(100n), 'r1'));
  unwrap(await env.orchestrator.applyEvent(captured));
  await env.orchestrator.get(id);
  return performance.now() - start;
}

describe('CPU budget', () => {
  it(`a full payment flow costs under ${String(FLOW_BUDGET_MS)} ms of CPU (median of ${String(FLOWS)})`, async () => {
    await flow(); // warm up the JIT
    const times = await Array.from({ length: FLOWS }).reduce<Promise<number[]>>(
      async (acc) => [...(await acc), await flow()],
      Promise.resolve([]),
    );
    const sorted = [...times].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? Infinity;
    expect(median).toBeLessThan(FLOW_BUDGET_MS);
  });
});
