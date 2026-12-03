/**
 * Crash-point testing: the enforcer for "every flow is recoverable" (AGENTS.md rule table).
 *
 * A shared step counter kills the process at step k, where a step is any store write, any request
 * before it reaches the provider (lost), or any request just after the provider executed it (response
 * lost). Then a NEW orchestrator starts on the same durable store, the client may or may not retry,
 * and the payment's alarm runs until nothing is due. For EVERY k we compare our records with the
 * simulated provider's ledger: no double charge, no lost or doubled capture/refund, nothing left pending.
 */
import { describe, expect, it } from 'vitest';
import { refundedTotal, SecretValue, type PaymentId } from '@payment/core';
import type { HttpRequest, HttpTransport, TransportResult } from '@payment/connector-kit';
import { CONNECTORS, StripeSimulator } from '@payment/connectors';
import { needsReconcile, Orchestrator, type PaymentRecord, type PaymentStore } from '@payment/orchestrator';
import { testClock, testDeps } from '@payment/orchestrator/testing';
import { command, pid, unwrap, usd } from './harness.ts';

class Crash extends Error {}

class CrashSwitch {
  step = 0;
  crashed = false;
  constructor(readonly at: number) {}
  tick(): void {
    this.step++;
    if (this.step !== this.at) return;
    this.crashed = true;
    throw new Crash(`crash at step ${String(this.at)}`);
  }
}

class CrashingStore implements PaymentStore {
  constructor(
    private readonly inner: PaymentStore,
    private readonly crash: CrashSwitch,
  ) {}
  get(id: PaymentId): Promise<PaymentRecord | null> {
    return this.inner.get(id);
  }
  async insert(record: PaymentRecord): Promise<{ inserted: boolean; record: PaymentRecord }> {
    this.crash.tick(); // the write is lost
    return this.inner.insert(record);
  }
  update(id: PaymentId, change: (c: PaymentRecord) => PaymentRecord): Promise<PaymentRecord | null> {
    return this.inner.update(id, (cur) => {
      const next = change(cur);
      if (next !== cur) this.crash.tick();
      return next;
    });
  }
  findByProviderRef(...args: Parameters<PaymentStore['findByProviderRef']>): Promise<PaymentId | null> {
    return this.inner.findByProviderRef(...args);
  }
}

class CrashingTransport implements HttpTransport {
  #refusals: number;
  constructor(
    private readonly provider: StripeSimulator,
    private readonly crash: CrashSwitch,
    refuseAfterCrash: boolean,
  ) {
    this.#refusals = refuseAfterCrash ? 2 : 0;
  }
  async send(request: HttpRequest): Promise<TransportResult> {
    if (this.crash.crashed && this.#refusals > 0) {
      // Unreachable for one whole call after our restart (both quick tries): "provably not executed"
      // for these tries only, which says nothing about the request sent before the crash.
      this.#refusals--;
      return { kind: 'not_sent', message: 'connection refused' };
    }
    this.crash.tick(); // lost before reaching the provider
    const result = await this.provider.send(request);
    this.crash.tick(); // the provider executed it; the response is lost
    return result;
  }
}

type Step = (o: Orchestrator, id: PaymentId) => Promise<unknown>;

const SCENARIOS: Record<string, readonly Step[]> = {
  'authorize, capture part, refund twice': [
    (o) => o.authorize(command({ captureMode: 'manual' })),
    (o, id) => o.capture(id, usd(600n), 'cap-1'),
    (o, id) => o.refund(id, usd(200n), 'ref-1'),
    (o, id) => o.refund(id, null, 'ref-2'),
  ],
  'authorize, void': [
    (o) => o.authorize(command({ captureMode: 'manual' })),
    (o, id) => o.void(id, 'void-1'),
  ],
  'authorize with automatic capture, refund': [
    (o) => o.authorize(command({ captureMode: 'automatic' })),
    (o, id) => o.refund(id, usd(1000n), 'ref-1'),
  ],
};

/** Every public method that changes a payment must appear in a crash scenario above. */
const COVERED = ['authorize', 'capture', 'void', 'refund'];
const RECOVERY = ['reconcile', 'wake', 'applyEvent'];
const READ_ONLY = ['constructor', 'get'];

async function run(
  steps: readonly Step[],
  crashAt: number,
  clientRetries: boolean,
  refuseAfterCrash = false,
) {
  const provider = new StripeSimulator();
  const crash = new CrashSwitch(crashAt);
  const clock = testClock();
  const base = testDeps(
    {
      transport: new CrashingTransport(provider, crash, refuseAfterCrash),
      connectors: CONNECTORS,
      accounts: {
        resolve: () =>
          Promise.resolve({
            baseUrl: 'https://api.stripe.sim',
            secrets: { secretKey: new SecretValue('sk') },
            settings: {},
          }),
      },
      routing: () => [pid('stripe')],
    },
    { clock },
  );
  const deps = { ...base, store: new CrashingStore(base.store, crash) };
  let orchestrator = new Orchestrator(deps);
  const id = command().paymentId;
  let crashed = false;
  for (const step of steps) {
    try {
      await step(orchestrator, id);
    } catch (e) {
      if (!(e instanceof Crash)) throw e;
      crashed = true;
      orchestrator = new Orchestrator(deps); // restart: in-memory state is gone, storage survives
      if (clientRetries) await step(orchestrator, id);
    }
  }
  // Let the payment's alarm run until nothing is due (time jumps straight to each follow-up).
  for (let i = 0; i < 25; i++) {
    const due = base.store.records.get(id)?.followUp;
    if (due?.reason !== 'uncertain') break;
    clock.advance(Math.max(0, due.at - clock.now()));
    await orchestrator.wake(id);
  }
  return {
    crashed,
    steps: crash.step,
    rec: base.store.records.get(id),
    truth: provider.ledger(),
    reviews: base.reviews,
  };
}

describe('crash at any step, then recover', () => {
  it('every state-changing Orchestrator method is covered by a crash scenario', () => {
    const methods = Object.getOwnPropertyNames(Orchestrator.prototype);
    const unknown = methods.filter((m) => ![...COVERED, ...RECOVERY, ...READ_ONLY].includes(m));
    expect(unknown, 'add a crash scenario for the new operation, then list it in COVERED').toEqual([]);
  });

  for (const [name, steps] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      const total = (await run(steps, Number.MAX_SAFE_INTEGER, false)).steps;
      expect(total).toBeGreaterThan(steps.length);
      for (let k = 1; k <= total; k++) {
        for (const [clientRetries, refuse] of [
          [false, false],
          [true, false],
          [false, true],
          [true, true],
        ] as const) {
          const { crashed, rec, truth, reviews } = await run(steps, k, clientRetries, refuse);
          const at = `crash at step ${String(k)}/${String(total)}, client retries: ${String(clientRetries)}, refused after restart: ${String(refuse)}`;
          expect(crashed, at).toBe(true);
          if (rec === undefined) {
            // Crashed before the first write: nothing may have reached the provider.
            expect(truth.intents, at).toBe(0);
            continue;
          }
          const p = rec.payment;
          expect(truth.intents, `${at}: never more than one charge`).toBeLessThanOrEqual(1);
          expect(needsReconcile(rec), `${at}: nothing left uncertain (${p.status})`).toBe(false);
          expect(reviews, at).toEqual([]);
          const live = truth.statuses.some((s) => s === 'requires_capture' || s === 'succeeded');
          if (p.status === 'failed' || p.status === 'declined')
            expect(live, `${at}: failed but charged`).toBe(false);
          expect(p.captured.minor, `${at}: captured matches the provider`).toBe(truth.captured);
          const refunded = unwrap(refundedTotal(p));
          expect(refunded.minor, `${at}: refunds match the provider`).toBe(truth.refunded);
          expect(refunded.minor <= p.captured.minor, at).toBe(true);
        }
      }
    });
  }
});
