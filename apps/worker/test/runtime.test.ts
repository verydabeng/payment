import { describe, expect, it } from 'vitest';
import { DEFAULT_RECOVERY, backoffMs } from '@payment/orchestrator';
import { DEFAULT_GUARD, GuardedTransport } from '@payment/connector-kit';
import { guardFromEnv, random, TenantGuardedTransport } from '../src/runtime.ts';

describe('runtime ports', () => {
  it("a simulated provider failing for one tenant trips only that tenant's breaker", async () => {
    const reached: string[] = [];
    const failing = {
      send: (r: { url: string }) => {
        reached.push(r.url.includes('/t/demo_a/') ? 'a' : 'b');
        return Promise.resolve({ kind: 'not_sent' as const, message: 'down' });
      },
    };
    const policy = { ...DEFAULT_GUARD, failureThreshold: 2 };
    const t = new TenantGuardedTransport(
      () => new GuardedTransport(failing, policy, Date.now, () => undefined),
    );
    const req = (tenant: string) => ({
      method: 'GET' as const,
      url: `https://api.stripe.sim/t/${tenant}/v1/payment_intents/pi_1`,
      headers: {},
      body: null,
    });
    const a = req('demo_a');
    await t.send(a, 1000);
    await t.send(a, 1000);
    await t.send(a, 1000);
    await t.send(a, 1000);
    expect(reached).toEqual(['a', 'a']); // open after 2 failures: calls 3 and 4 refused without sending
    await t.send(req('demo_b'), 1000);
    expect(reached).toEqual(['a', 'a', 'b']); // demo_b's breaker is still closed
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
