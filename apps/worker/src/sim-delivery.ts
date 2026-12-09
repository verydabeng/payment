import type { SimEvent } from '@payment/connectors';

/** Requests one simulator keeps. A demo sandbox needs a few hundred; past this it refuses new work. */
export const MAX_LOG = 5_000;
/** A simulator nobody has called for this long deletes itself (the demo tenant is gone by then). */
export const IDLE_TTL_MS = 86_400_000;
/** Webhooks leave shortly after the API response, like a real provider's. */
export const DELIVERY_DELAY_MS = 1_000;
/** Chaotic profile: each webhook is sent twice, each copy after a random delay in this range. */
export const CHAOS_COPIES = 2;
export const CHAOS_DELAY_MS = { min: 2_000, max: 15_000 } as const;
/** Failed deliveries (e.g. 503 while the index catches up) retry with backoff, then give up. */
export const MAX_DELIVERY_ATTEMPTS = 8;
/** Uniform in [min, max] from the platform CSPRNG. */
const between = (min: number, max: number): number =>
  min + Math.floor(((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32) * (max - min + 1));

/** When each copy of an event is delivered, relative to `now`. */
export function deliveryTimes(event: SimEvent, nowMs: number, random = between): number[] {
  if (!event.chaotic) return [nowMs + DELIVERY_DELAY_MS];
  return Array.from({ length: CHAOS_COPIES }, () => nowMs + random(CHAOS_DELAY_MS.min, CHAOS_DELAY_MS.max));
}

export const retryDelayMs = (attempts: number): number => Math.min(2_000 * 2 ** attempts, 60_000);
