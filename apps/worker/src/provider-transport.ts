import { consoleLogger, GuardedTransport, type HttpTransport } from '@payment/connector-kit';
import { memoizeByObject } from '@payment/core';
import type { Env } from './env.ts';
import { guardFromEnv, RuntimeTransport, TenantGuardedTransport } from './runtime.ts';
import type { SimRouter } from './sim-routing.ts';

/** Simulated provider calls go to the tenant's simulator object for that provider. */
function durableSimRouter(ns: Env['SIMULATORS']): SimRouter {
  return (call) => ns.get(ns.idFromName(`${call.host}|${call.tenant}`)).call(call);
}

/**
 * The provider transport for this isolate: circuit breaker and concurrency limit per provider host
 * (per tenant for simulated providers), one `provider call` log line per call (the latency and
 * error-rate metric). Shared by every payment object in the isolate (keyed by env).
 */
export const transportFor = memoizeByObject((env: Env): HttpTransport => {
  const inner = new RuntimeTransport(durableSimRouter(env.SIMULATORS));
  const policy = guardFromEnv(env);
  return new TenantGuardedTransport(
    () =>
      new GuardedTransport(inner, policy, Date.now, (o) => {
        consoleLogger.log(o.refused ? 'warn' : 'info', 'provider call', { ...o });
      }),
  );
});
