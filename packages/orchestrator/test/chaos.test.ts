/**
 * Chaos: random client operations (some concurrent) over a provider whose network fails at random:
 * requests lost before the provider, responses lost after it executed, 503s, refused connections,
 * and our own process dying right after the provider executed (restart on the same store). Then the payment's alarm runs, still on a flaky network (recovery must not trust a failure on a
 * resumed send), until the faults run out. Whatever happened, our record must match the
 * provider's ledger, with nothing double-executed and nothing left uncertain. Complements the crash
 * test (exhaustive over one fault) with many faults at once.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { refundedTotal, SecretValue, type PaymentId } from '@payment/core';
import type { HttpRequest, HttpTransport, TransportResult } from '@payment/connector-kit';
import { CONNECTORS, StripeSimulator } from '@payment/connectors';
import { needsReconcile, Orchestrator } from '@payment/orchestrator';
import { testClock, testDeps } from '@payment/orchestrator/testing';
import { command, pid, unwrap, usd } from './harness.ts';

class Crash extends Error {}
type Fault = 'ok' | 'lost_before' | 'lost_after' | 'status_503' | 'refused' | 'crash_after';

/** Weighted toward refusals: the dangerous case is a failure on the send that RESUMES lost work. */
const fault: fc.Arbitrary<Fault> = fc.oneof(
  { arbitrary: fc.constant<Fault>('ok'), weight: 3 },
  { arbitrary: fc.constant<Fault>('refused'), weight: 3 },
  { arbitrary: fc.constant<Fault>('status_503'), weight: 1 },
  { arbitrary: fc.constant<Fault>('lost_before'), weight: 1 },
  { arbitrary: fc.constant<Fault>('lost_after'), weight: 1 },
  { arbitrary: fc.constant<Fault>('crash_after'), weight: 2 },
);

/**
 * Counterexamples found once, replayed on every run. Each line is a bug the code once had (or that a
 * mutation re-introduced) and that random search needed thousands of runs to find.
 */
const REGRESSIONS: [Fault[], [Op, boolean][]][] = [
  // Refund executed, process died, both resumed tries refused: "not executed" must not be trusted.
  [
    ['ok', 'ok', 'crash_after', 'refused', 'refused'],
    [
      [{ kind: 'capture', minor: null }, false],
      [{ kind: 'refund', minor: null }, false],
    ],
  ],
];

/** Plays one fault per request from the queue; healthy once it is empty. */
class ChaosTransport implements HttpTransport {
  constructor(
    private readonly provider: StripeSimulator,
    private readonly faults: Fault[],
  ) {}
  async send(request: HttpRequest): Promise<TransportResult> {
    const fault = this.faults.shift() ?? 'ok';
    switch (fault) {
      case 'ok':
        return this.provider.send(request);
      case 'lost_before':
        return { kind: 'no_response', message: 'timeout (never arrived)' };
      case 'lost_after':
        await this.provider.send(request);
        return { kind: 'no_response', message: 'timeout (executed)' };
      case 'status_503':
        return { kind: 'response', response: { status: 503, headers: {}, body: '{}' } };
      case 'refused':
        return { kind: 'not_sent', message: 'connection refused' };
      case 'crash_after':
        await this.provider.send(request);
        throw new Crash('process died after the provider executed');
    }
  }
}

type Op =
  | { readonly kind: 'capture'; readonly minor: bigint | null }
  | { readonly kind: 'refund'; readonly minor: bigint | null }
  | { readonly kind: 'void' }
  | { readonly kind: 'retry_authorize' };

const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('capture' as const), minor: fc.option(fc.bigInt(1n, 1000n), { nil: null }) }),
  fc.record({ kind: fc.constant('refund' as const), minor: fc.option(fc.bigInt(1n, 600n), { nil: null }) }),
  fc.record({ kind: fc.constant('void' as const) }),
  fc.record({ kind: fc.constant('retry_authorize' as const) }),
);

function perform(o: Orchestrator, id: PaymentId, x: Op, key: string): Promise<unknown> {
  switch (x.kind) {
    case 'capture':
      return o.capture(id, x.minor === null ? null : usd(x.minor), key);
    case 'refund':
      return o.refund(id, x.minor === null ? null : usd(x.minor), key);
    case 'void':
      return o.void(id, key);
    case 'retry_authorize':
      return o.authorize(command({ captureMode: 'manual' }));
  }
}

describe('chaos', () => {
  it('random faults and operations: our record always ends equal to the provider ledger', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fault, { maxLength: 24 }),
        fc.array(fc.tuple(op, fc.boolean()), { maxLength: 6 }),
        async (faults, ops) => {
          const provider = new StripeSimulator();
          const net = new ChaosTransport(provider, [...faults]);
          const clock = testClock();
          const deps = testDeps(
            {
              transport: net,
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
          // A crash loses everything in memory; a new orchestrator starts on the same durable store.
          const process = { o: new Orchestrator(deps) };
          const survive = async (work: (o: Orchestrator) => Promise<unknown>): Promise<void> => {
            try {
              await work(process.o);
            } catch (e) {
              if (!(e instanceof Crash)) throw e;
              process.o = new Orchestrator(deps);
            }
          };
          const id = command().paymentId;
          await survive((o) => o.authorize(command({ captureMode: 'manual' })));
          // [op, concurrent]: a concurrent op is sent twice at once (a client double-submit).
          await ops.reduce(async (prev, [x, concurrent], i) => {
            await prev;
            const key = `k-${String(i)}`;
            await (concurrent
              ? Promise.all([survive((o) => perform(o, id, x, key)), survive((o) => perform(o, id, x, key))])
              : survive((o) => perform(o, id, x, key)));
          }, Promise.resolve());

          for (let i = 0; i < 40; i++) {
            const due = deps.store.records.get(id)?.followUp;
            if (due?.reason !== 'uncertain') break;
            clock.advance(Math.max(0, due.at - clock.now()));
            await survive((o) => o.wake(id));
          }

          const rec = deps.store.records.get(id);
          const truth = provider.ledger();
          if (rec === undefined) return;
          const p = rec.payment;
          expect(truth.intents, 'never more than one charge').toBeLessThanOrEqual(1);
          expect(needsReconcile(rec), `nothing left uncertain (${p.status})`).toBe(false);
          expect(deps.reviews).toEqual([]);
          const live = truth.statuses.some((s) => s === 'requires_capture' || s === 'succeeded');
          if (p.status === 'failed' || p.status === 'declined')
            expect(live, 'failed but charged').toBe(false);
          expect(p.captured.minor, 'captured matches the provider').toBe(truth.captured);
          const refunded = unwrap(refundedTotal(p)).minor;
          expect(refunded, 'refunds match the provider').toBe(truth.refunded);
          expect(refunded <= p.captured.minor).toBe(true);
        },
      ),
      { numRuns: 1000, examples: REGRESSIONS },
    );
  });
});
