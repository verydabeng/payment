import { describe, expect, it } from 'vitest';
import { DEFAULT_RECOVERY, backoffMs } from '@payment/orchestrator';
import { DEFAULT_GUARD, GuardedTransport } from '@payment/connector-kit';
import { guardFromEnv, random, transportFor } from '../src/runtime.ts';

describe('runtime ports', () => {
  it('provider calls go through one guarded transport per isolate (breaker + bulkhead + metrics)', () => {
    const env = {};
    expect(transportFor(env)).toBeInstanceOf(GuardedTransport);
    expect(transportFor(env)).toBe(transportFor(env));
  });

  it('PROVIDER_MAX_IN_FLIGHT tunes the bulkhead; garbage falls back to the default', () => {
    expect(guardFromEnv({ PROVIDER_MAX_IN_FLIGHT: '16' }).maxInFlight).toBe(16);
    expect(guardFromEnv({ PROVIDER_MAX_IN_FLIGHT: '-1' })).toEqual(DEFAULT_GUARD);
    expect(guardFromEnv({ PROVIDER_MAX_IN_FLIGHT: 'lots' })).toEqual(DEFAULT_GUARD);
    expect(guardFromEnv({})).toEqual(DEFAULT_GUARD);
  });

  it('random is uniform in [0, 1), so backoff jitter stays within its step', () => {
    const draws = Array.from({ length: 2000 }, () => random.next());
    expect(draws.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(Math.max(...draws)).toBeGreaterThan(0.9);
    const delays = draws.map((j) => backoffMs(DEFAULT_RECOVERY, 0, j));
    expect(Math.max(...delays)).toBeLessThanOrEqual(DEFAULT_RECOVERY.baseDelayMs);
  });

  it('backoff refuses a jitter outside [0, 1) instead of scheduling a giant delay', () => {
    expect(() => backoffMs(DEFAULT_RECOVERY, 0, 4_000_000_000)).toThrow(RangeError);
  });
});
