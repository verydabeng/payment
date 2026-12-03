import { err, instant, memoizeByObject, SecretValue, type Instant, type PaymentId } from '@payment/core';
import { consoleLogger, inBatches } from '@payment/connector-kit';
import { createGateway, DEFAULT_MAX_IN_FLIGHT, staticTenants, type PaymentService } from '@payment/gateway';
import { apiKeysFromEnv, bootstrapTenants, envString, webhookSecretsFromEnv } from './config.ts';
import type { Env } from './env.ts';
import { refKey, WATCH_PREFIX } from './projection.ts';
import { routingFromEnv } from './runtime.ts';

export { PaymentObject } from './payment-object.ts';

/** Watched payments poked per cron run, and how many at once (subrequest limits). */
const SWEEP_PAGE = 500;
const SWEEP_CONCURRENCY = 25;
const SWEEP_CURSOR = 'sweep:cursor';

const now = (): Instant => {
  const r = instant(Date.now());
  if (!r.ok) throw new Error('clock returned an invalid instant');
  return r.value;
};

const stubFor = (env: Env, id: string) => env.PAYMENTS.get(env.PAYMENTS.idFromName(id));

/** Routes each call to the payment's own Durable Object (id derived from the payment id). */
function payments(env: Env): PaymentService {
  return {
    authorize: (cmd) => stubFor(env, cmd.paymentId).authorize(cmd),
    get: (id: PaymentId) => stubFor(env, id).get(id),
    capture: (id, amount, key) => stubFor(env, id).capture(id, amount, key),
    void: (id, key) => stubFor(env, id).void(id, key),
    refund: (id, amount, key) => stubFor(env, id).refund(id, amount, key),
    async applyEvent(event) {
      const ref = event.payment?.providerRef ?? event.refund?.providerPaymentRef ?? event.resyncRef;
      const id = ref === null ? null : await env.INDEX.get(refKey(event.provider, ref));
      if (id === null) return err({ kind: 'not_found' });
      return stubFor(env, id).applyEvent(event);
    },
  };
}

type Handler = (request: Request) => Promise<Response>;

/**
 * Config parsing and gateway construction, once per isolate (env is stable for an isolate's life;
 * changing a secret deploys a new isolate). Never per request: that cost is paid at every TPS.
 */
const gatewayFor = memoizeByObject((env: Env): Handler => {
  const keys = apiKeysFromEnv(envString(env, 'BOOTSTRAP_API_KEYS'));
  const pepper = envString(env, 'API_KEY_PEPPER');
  if (!keys.ok || pepper === null) {
    const reason = keys.ok ? 'API_KEY_PEPPER missing' : keys.error;
    return () => {
      consoleLogger.log('error', 'configuration invalid', { reason });
      const body = JSON.stringify({ error: { type: 'internal', message: 'gateway is not configured' } });
      return Promise.resolve(new Response(body, { status: 500 }));
    };
  }
  const webhookSecrets: Record<string, readonly SecretValue[]> = {};
  for (const t of bootstrapTenants(keys.value)) {
    for (const p of routingFromEnv(env.ROUTING)) webhookSecrets[`${t}:${p}`] = webhookSecretsFromEnv(env, p);
  }
  return createGateway({
    payments: payments(env),
    tenants: staticTenants({ pepper: new SecretValue(pepper), apiKeys: keys.value, webhookSecrets, now }),
    now,
    logger: consoleLogger,
    publicOrigin: env.PUBLIC_ORIGIN === undefined || env.PUBLIC_ORIGIN === '' ? null : env.PUBLIC_ORIGIN,
    maxInFlight: DEFAULT_MAX_IN_FLIGHT,
  });
});

/**
 * Safety net under the per-payment alarms. Those are written atomically with the record, so our own
 * crash can't lose them; this covers a platform-side loss. Pokes one page of watched payments per run,
 * continuing from a stored cursor.
 */
async function sweep(env: Env): Promise<void> {
  const cursor = await env.INDEX.get(SWEEP_CURSOR);
  const page = await env.INDEX.list(
    cursor === null
      ? { prefix: WATCH_PREFIX, limit: SWEEP_PAGE }
      : { prefix: WATCH_PREFIX, limit: SWEEP_PAGE, cursor },
  );
  await inBatches(page.keys, SWEEP_CONCURRENCY, (k) =>
    stubFor(env, k.name.slice(WATCH_PREFIX.length)).heal(),
  );
  await (page.list_complete
    ? env.INDEX.delete(SWEEP_CURSOR)
    : env.INDEX.put(SWEEP_CURSOR, page.cursor, { expirationTtl: 86_400 }));
  consoleLogger.log('info', 'sweep', { poked: page.keys.length, complete: page.list_complete });
}

export default {
  fetch(request, env): Promise<Response> {
    return gatewayFor(env)(request);
  },
  scheduled(_controller, env, ctx): void {
    ctx.waitUntil(sweep(env));
  },
} satisfies ExportedHandler<Env>;
