import { describe, expect, it } from 'vitest';
import { DEFAULT_RECOVERY, backoffMs } from '@payment/orchestrator';
import { random } from '../src/runtime.ts';

describe('runtime ports', () => {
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
