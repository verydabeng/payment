/**
 * The demo runs on the Workers Free plan. Its daily caps (KV: 1,000 writes, deletes and lists) reset at
 * 00:00 UTC; past one, the operation throws. Visitors then get a clear "come back later", not a 500.
 */

/** Matches Cloudflare's daily-limit errors (e.g. "KV put() limit exceeded for the day."). */
export const isDailyLimit = (e: unknown): boolean =>
  e instanceof Error && /limit exceeded|exceeded .*limit|daily limit/i.test(e.message);

export function nextUtcMidnight(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** Header the demo page watches for; its value is when capacity returns (ISO 8601). */
export const CAPACITY_HEADER = 'x-demo-capacity-resets-at';

export function capacityReached(nowMs: number): Response {
  const resets = nextUtcMidnight(nowMs);
  return new Response(
    JSON.stringify({
      error: {
        type: 'demo_capacity',
        message: "today's free demo capacity is used up; it resets at 00:00 UTC",
      },
    }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json',
        'retry-after': String(Math.ceil((resets - nowMs) / 1000)),
        [CAPACITY_HEADER]: new Date(resets).toISOString(),
      },
    },
  );
}
