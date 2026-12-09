import { describe, expect, it } from 'vitest';
import {
  createPayment,
  instant,
  money,
  parseCurrency,
  parsePaymentId,
  parseProviderId,
  parseTenantId,
} from '@payment/core';
import type { PaymentRecord } from '@payment/orchestrator';
import {
  alarmAt,
  indexWrites,
  MIN_ALARM_DELAY_MS,
  projectionOf,
  PUBLISH_RETRY_MAX_MS,
  PUBLISH_RETRY_MS,
  REF_TTL_SECONDS,
  WATCH_TTL_SECONDS,
  refKey,
  samePublication,
  watchKey,
} from '../src/projection.ts';

const id = (() => {
  const r = parsePaymentId('pay_1');
  if (!r.ok) throw new Error('bad id');
  return r.value;
})();
const stripe = (() => {
  const r = parseProviderId('stripe');
  if (!r.ok) throw new Error('bad provider');
  return r.value;
})();

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

function rec(over: { providerRef?: string; uncertainAt?: number }): PaymentRecord {
  const payment = must(
    createPayment({
      id,
      tenantId: must(parseTenantId('t1')),
      merchantReference: 'o1',
      amount: must(money(1000n, must(parseCurrency('USD')))),
      captureMode: 'manual',
      now: must(instant(0)),
    }),
  );
  return {
    payment: {
      ...payment,
      provider: over.providerRef === undefined ? null : stripe,
      providerRef: over.providerRef ?? null,
    },
    requestHash: 'h',
    tokens: {},
    returnUrl: null,
    attempt: null,
    triedProviders: [],
    operations: {},
    followUp:
      over.uncertainAt === undefined
        ? null
        : { reason: 'uncertain', at: must(instant(over.uncertainAt)), attempts: 0 },
    review: null,
    seenEvents: [],
  };
}

describe('index projection (level-triggered outbox)', () => {
  it('publishes the ref and the watch entry, then nothing until something changes', () => {
    const r = rec({ providerRef: 'pi_1', uncertainAt: 5 });
    const desired = projectionOf(r);
    expect(indexWrites(id, desired, null)).toEqual([
      { op: 'put', key: refKey(stripe, 'pi_1'), value: id, ttlSeconds: REF_TTL_SECONDS },
      { op: 'put', key: watchKey(id), value: id, ttlSeconds: WATCH_TTL_SECONDS },
    ]);
    expect(indexWrites(id, desired, desired)).toEqual([]);
    expect(samePublication(desired, desired)).toBe(true);
  });

  it('unwatches once nothing is uncertain', () => {
    const before = projectionOf(rec({ providerRef: 'pi_1', uncertainAt: 5 }));
    const after = projectionOf(rec({ providerRef: 'pi_1' }));
    expect(indexWrites(id, after, before)).toEqual([{ op: 'delete', key: watchKey(id) }]);
  });

  it('a crash between the record write and the publish leaves an alarm that retries it', () => {
    const r = rec({ providerRef: 'pi_1' });
    expect(alarmAt(r, 0, 1_000)).toBe(1_000 + PUBLISH_RETRY_MS);
    expect(alarmAt(r, null, 1_000)).toBeNull();
  });

  it('backs off while publishing keeps failing (a KV outage or daily cap), up to hourly', () => {
    const r = rec({ providerRef: 'pi_1' });
    expect([0, 1, 2, 3].map((n) => alarmAt(r, n, 0))).toEqual([5_000, 10_000, 20_000, 40_000]);
    expect(alarmAt(r, 50, 0)).toBe(PUBLISH_RETRY_MAX_MS);
  });

  it('never arms an alarm in the past', () => {
    expect(alarmAt(rec({ uncertainAt: 10 }), null, 1_000)).toBe(1_000 + MIN_ALARM_DELAY_MS);
  });
});
