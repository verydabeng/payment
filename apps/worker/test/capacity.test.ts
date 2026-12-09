import { describe, expect, it } from 'vitest';
import { CAPACITY_HEADER, capacityReached, isDailyLimit, nextUtcMidnight } from '../src/capacity.ts';

describe('free-plan daily capacity', () => {
  it("recognises Cloudflare's daily-limit errors, and only those", () => {
    expect(isDailyLimit(new Error('KV put() limit exceeded for the day.'))).toBe(true);
    expect(isDailyLimit(new Error('KV list() limit exceeded for the day.'))).toBe(true);
    expect(isDailyLimit(new Error('Network connection lost.'))).toBe(false);
    expect(isDailyLimit('limit exceeded')).toBe(false);
  });

  it('resets at the next 00:00 UTC', () => {
    expect(nextUtcMidnight(Date.parse('2026-12-09T23:59:59Z'))).toBe(Date.parse('2026-12-10T00:00:00Z'));
    expect(nextUtcMidnight(Date.parse('2026-12-31T00:00:00Z'))).toBe(Date.parse('2027-01-01T00:00:00Z'));
  });

  it('answers 503 with when to come back, for the page to show', async () => {
    const r = capacityReached(Date.parse('2026-12-09T22:00:00Z'));
    expect(r.status).toBe(503);
    expect(r.headers.get(CAPACITY_HEADER)).toBe('2026-12-10T00:00:00.000Z');
    expect(r.headers.get('retry-after')).toBe('7200');
    expect(await r.json()).toMatchObject({ error: { type: 'demo_capacity' } });
  });
});
