import type { PaymentId, ProviderId } from '@payment/core';
import type { PaymentRecord } from '@payment/orchestrator';

/**
 * What a payment record implies outside its Durable Object: the provider-ref -> payment index (so
 * webhooks can find it) and the watch list (so the cron sweep can find payments with pending work).
 * The KV namespace can't be written atomically with the DO, so this is level-triggered, like a
 * Kubernetes controller: compute the desired entries, diff against what was last published, converge.
 * A crash between the two writes is repaired by the next run (the DO alarm guarantees there is one).
 */
export interface Projection {
  readonly ref: string | null;
  readonly watched: boolean;
}

export type IndexWrite =
  | { readonly op: 'put'; readonly key: string; readonly value: string; readonly ttlSeconds: number }
  | { readonly op: 'delete'; readonly key: string };

const DAY_S = 86_400;
/** Disputes and late refunds can arrive months after a payment; keep its index entry well beyond that. */
export const REF_TTL_SECONDS = 400 * DAY_S;
/** A payment uncertain for this long is long past review; the entry just stops occupying the sweep. */
export const WATCH_TTL_SECONDS = 30 * DAY_S;
/** If publishing failed, retry this soon (the alarm carries it), doubling per failure up to the max. */
export const PUBLISH_RETRY_MS = 5_000;
/** A KV outage or daily cap can last hours: back off to hourly instead of waking every 5 s. */
export const PUBLISH_RETRY_MAX_MS = 3_600_000;

export const publishRetryMs = (failures: number): number =>
  Math.min(PUBLISH_RETRY_MS * 2 ** Math.min(failures, 20), PUBLISH_RETRY_MAX_MS);
/** Never re-arm an alarm in the past: a wake that failed to reschedule retries after this floor. */
export const MIN_ALARM_DELAY_MS = 1_000;

export const refKey = (provider: ProviderId, ref: string): string => `ref:${provider}:${ref}`;
export const WATCH_PREFIX = 'watch:';
export const watchKey = (id: PaymentId): string => `${WATCH_PREFIX}${id}`;

export function projectionOf(rec: PaymentRecord | null): Projection {
  const provider = rec?.payment.provider ?? null;
  const providerRef = rec?.payment.providerRef ?? null;
  return {
    ref: provider !== null && providerRef !== null ? refKey(provider, providerRef) : null,
    watched: rec?.followUp?.reason === 'uncertain',
  };
}

export function samePublication(a: Projection, b: Projection | null): boolean {
  return b !== null && a.ref === b.ref && a.watched === b.watched;
}

export function indexWrites(id: PaymentId, desired: Projection, published: Projection | null): IndexWrite[] {
  const writes: IndexWrite[] = [];
  const before = published ?? { ref: null, watched: false };
  if (desired.ref !== before.ref) {
    if (before.ref !== null) writes.push({ op: 'delete', key: before.ref });
    if (desired.ref !== null)
      writes.push({ op: 'put', key: desired.ref, value: id, ttlSeconds: REF_TTL_SECONDS });
  }
  if (desired.watched !== before.watched) {
    writes.push(
      desired.watched
        ? { op: 'put', key: watchKey(id), value: id, ttlSeconds: WATCH_TTL_SECONDS }
        : { op: 'delete', key: watchKey(id) },
    );
  }
  return writes;
}

/** When the payment's alarm must fire: its follow-up, or soon if the index is behind. */
/** `publishFailures`: null when the index is up to date, else how many publish attempts failed in a row. */
export function alarmAt(
  rec: PaymentRecord | null,
  publishFailures: number | null,
  nowMs: number,
): number | null {
  const retry = publishFailures === null ? null : nowMs + publishRetryMs(publishFailures);
  const due = [rec?.followUp?.at ?? null, retry].filter((t): t is number => t !== null);
  if (due.length === 0) return null;
  return Math.max(Math.min(...due), nowMs + MIN_ALARM_DELAY_MS);
}
