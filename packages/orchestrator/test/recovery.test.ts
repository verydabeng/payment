import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { refundedTotal, type CanonicalEvent } from '@payment/core';
import { DEFAULT_RECOVERY, Orchestrator, SEEN_EVENTS_KEPT } from '@payment/orchestrator';
import { command, pid, setup, stripePI, stripeRefund, timeout, unwrap, usd } from './harness.ts';

const HOUR = 3_600_000;

describe('write-ahead follow-up', () => {
  it('the alarm is durable BEFORE the provider is called', async () => {
    const { net, store, orchestrator } = setup();
    net.script('stripe', stripePI('requires_capture'));
    let followUpAtSend: unknown = 'not sent';
    net.onSend = () => {
      followUpAtSend = [...store.records.values()][0]?.followUp?.reason;
    };
    unwrap(await orchestrator.authorize(command()));
    expect(followUpAtSend).toBe('uncertain');
  });

  it('an authorized payment wakes once at its authorization window, not every hour', async () => {
    const { net, store, orchestrator } = setup();
    net.script('stripe', stripePI('requires_capture'));
    const p = unwrap(await orchestrator.authorize(command()));
    expect(store.records.get(p.id)?.followUp).toMatchObject({
      reason: 'auth_expiry',
      at: p.createdAt + 7 * 24 * HOUR,
    });
  });

  it('nothing is scheduled once a payment is final', async () => {
    const { net, store, orchestrator } = setup();
    net.script('stripe', stripePI('succeeded', { amount_received: 1000 }));
    const p = unwrap(await orchestrator.authorize(command({ captureMode: 'automatic' })));
    expect(store.records.get(p.id)?.followUp).toBeNull();
  });
});

describe('bounded self-healing', () => {
  it('backs off, then flags the payment for review (and keeps trying)', async () => {
    const { net, store, orchestrator, tick, deps } = setup();
    net.script('stripe', timeout, timeout);
    const p = unwrap(await orchestrator.authorize(command()));
    let delays: number[] = [];
    for (let i = 0; i < DEFAULT_RECOVERY.reviewAfterAttempts; i++) {
      const due = store.records.get(p.id)?.followUp;
      if (!due) throw new Error('follow-up missing');
      net.script('stripe', timeout, timeout);
      tick(due.at - deps.clock.now());
      await orchestrator.wake(p.id);
      const next = store.records.get(p.id)?.followUp;
      if (next) delays = [...delays, next.at - deps.clock.now()];
    }
    expect(delays.every((d, i) => i === 0 || d >= (delays[i - 1] ?? 0))).toBe(true);
    expect(Math.max(...delays)).toBeLessThanOrEqual(DEFAULT_RECOVERY.maxDelayMs);
    expect(store.records.get(p.id)?.review?.reason).toMatch(/unresolved after 12/);
    expect(deps.reviews).toHaveLength(1);
    expect(store.records.get(p.id)?.followUp).not.toBeNull();
  });

  it('never replays an attempt past the provider idempotency window', async () => {
    const { net, orchestrator, tick, deps } = setup();
    net.script('stripe', timeout, timeout);
    const p = unwrap(await orchestrator.authorize(command()));
    const sent = net.requests.length;
    tick(25 * HOUR);
    await orchestrator.reconcile(p.id);
    expect(net.requests.length).toBe(sent);
    expect(deps.reviews[0]?.reason).toMatch(/idempotency window/);
  });

  it('a wake-up that is not due yet does nothing', async () => {
    const { net, orchestrator } = setup();
    net.script('stripe', timeout, timeout);
    const p = unwrap(await orchestrator.authorize(command()));
    const sent = net.requests.length;
    await orchestrator.wake(p.id);
    expect(net.requests.length).toBe(sent);
  });

  it('refuses a recovery policy whose first alarm could fire inside a running request', () => {
    const { deps } = setup();
    expect(
      () => new Orchestrator({ ...deps, recovery: { ...deps.recovery, baseDelayMs: deps.limits.budgetMs } }),
    ).toThrow(/alarm could fire/);
  });
});

describe('request deadline', () => {
  it('defers instead of starting a call it has no time for; the alarm sends it later', async () => {
    const { net, store, orchestrator, deps } = setup();
    const slow = new Orchestrator({ ...deps, limits: { ...deps.limits, budgetMs: 100, minCallMs: 500 } });
    const p = unwrap(await slow.authorize(command()));
    expect(net.requests).toHaveLength(0);
    expect(p.status).toBe('created');
    expect(store.records.get(p.id)?.followUp?.reason).toBe('uncertain');
    net.script('stripe', stripePI('requires_capture'));
    expect(unwrap(await orchestrator.reconcile(p.id)).status).toBe('authorized');
  });
});

describe('concurrency (every interleaving of provider responses)', () => {
  it('two refunds and a webhook on one payment: no lost update, no over-refund', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async (s) => {
        const { net, store, orchestrator } = setup();
        const id = command().paymentId;
        net.script('stripe', stripePI('requires_capture'), stripePI('succeeded'));
        unwrap(await orchestrator.authorize(command()));
        unwrap(await orchestrator.capture(id, null, 'c1'));
        net.script('stripe', stripeRefund('re_a', 400n), stripeRefund('re_b', 400n));
        net.gate = (r) => s.schedule(r);
        const event: CanonicalEvent = {
          provider: pid('stripe'),
          providerEventId: 'evt_late',
          occurredAt: null,
          payment: {
            providerRef: 'pi_1',
            status: 'captured',
            authorized: usd(1000n),
            captured: usd(1000n),
            refunded: null,
            version: 7,
            action: null,
          },
          refund: null,
          resyncRef: null,
        };
        const all = Promise.all([
          orchestrator.refund(id, usd(400n), 'r1'),
          orchestrator.refund(id, usd(400n), 'r2'),
          orchestrator.applyEvent(event),
        ]);
        await s.waitFor(all);
        const p = store.records.get(id)?.payment;
        expect(p?.refunds.map((r) => r.status).sort()).toEqual(['succeeded', 'succeeded']);
        expect(p && unwrap(refundedTotal(p)).minor).toBe(800n);
      }),
      { numRuns: 50 },
    );
  });

  it('concurrent duplicate requests share one provider call', async () => {
    const { net, orchestrator } = setup();
    const id = command().paymentId;
    net.script('stripe', stripePI('requires_capture'), stripePI('succeeded'));
    unwrap(await orchestrator.authorize(command()));
    const [a, b] = await Promise.all([
      orchestrator.capture(id, null, 'c1'),
      orchestrator.capture(id, null, 'c1'),
    ]);
    expect(unwrap(a).status).toBe('captured');
    expect(unwrap(b).status).toBe('captured');
    expect(net.sent('stripe').filter((r) => r.url.endsWith('/capture'))).toHaveLength(1);
  });
});

describe('bounded storage', () => {
  it('remembers at most SEEN_EVENTS_KEPT event ids per payment', async () => {
    const { net, store, orchestrator } = setup();
    net.script('stripe', stripePI('requires_capture'));
    const p = unwrap(await orchestrator.authorize(command()));
    for (let v = 1; v <= SEEN_EVENTS_KEPT + 10; v++) {
      await orchestrator.applyEvent({
        provider: pid('stripe'),
        providerEventId: `evt_${String(v)}`,
        occurredAt: null,
        payment: {
          providerRef: 'pi_1',
          status: 'partially_captured',
          authorized: usd(1000n),
          captured: usd(BigInt(v)),
          refunded: null,
          version: v,
          action: null,
        },
        refund: null,
        resyncRef: null,
      });
    }
    expect(store.records.get(p.id)?.seenEvents).toHaveLength(SEEN_EVENTS_KEPT);
  });
});
