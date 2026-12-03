import {
  instant,
  parseAttemptId,
  parsePaymentId,
  parseRefundId,
  type Instant,
  type PaymentId,
} from '@payment/core';
import { DEFAULT_LIMITS, DEFAULT_RECOVERY } from './defaults.ts';
import { InMemoryPaymentStore } from './memory-store.ts';
import type { OrchestratorDeps } from './ports.ts';

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`test fixture invalid: ${JSON.stringify(r.error)}`);
  return r.value;
}

export const T0: Instant = must(instant(1_764_547_200_000));

/** A settable clock for tests. */
export function testClock(start: Instant = T0): { now(): Instant; advance(ms: number): void } {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      t = must(instant(t + ms));
    },
  };
}

/** Deterministic ids: `pay_…`, attempt UUIDs, `re_…`, from one counter per call. */
export function sequentialIds(): OrchestratorDeps['ids'] {
  let n = 0;
  const seq = (): string => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  return {
    paymentId: () => must(parsePaymentId(`pay_${seq()}`)),
    attemptId: () => must(parseAttemptId(seq())),
    refundId: () => must(parseRefundId(`re_${seq()}`)),
  };
}

export interface TestDeps extends OrchestratorDeps {
  readonly store: InMemoryPaymentStore;
  readonly reviews: { readonly payment: PaymentId; readonly reason: string }[];
}

/**
 * The one way tests build OrchestratorDeps, so a new dependency is added here once instead of in every
 * test. Defaults: in-memory store, fixed clock, jitter 0.5, one quick retry, production limits/recovery.
 */
export function testDeps(
  required: Pick<OrchestratorDeps, 'transport' | 'connectors' | 'accounts' | 'routing'>,
  overrides: Partial<Omit<OrchestratorDeps, 'store'>> & { store?: InMemoryPaymentStore } = {},
): TestDeps {
  const reviews: { payment: PaymentId; reason: string }[] = [];
  return {
    store: new InMemoryPaymentStore(),
    observer: {
      reviewNeeded: (payment, reason) => {
        reviews.push({ payment, reason });
      },
    },
    clock: { now: () => T0 },
    random: { next: () => 0.5 },
    ids: sequentialIds(),
    retry: { maxAttempts: 2, baseDelayMs: 1, sleep: () => Promise.resolve() },
    limits: DEFAULT_LIMITS,
    recovery: DEFAULT_RECOVERY,
    ...required,
    ...overrides,
    reviews,
  };
}
