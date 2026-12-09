import { err, instant, memoizeByObject, SecretValue, type Instant, type PaymentId } from '@payment/core';
import { consoleLogger } from '@payment/connector-kit';
import { CONNECTORS } from '@payment/connectors';
import { createGateway, DEFAULT_MAX_IN_FLIGHT, type PaymentService } from '@payment/gateway';
import {
  apiKeysFromEnv,
  bootstrapTenants,
  contextFromEnv,
  envString,
  webhookSecretsFromEnv,
} from './config.ts';
import { workerTenants } from './demo-tenants.ts';
import type { Env } from './env.ts';
import type { PaymentObject } from './payment-object.ts';
import { refKey } from './projection.ts';
import { routingFromEnv } from './runtime.ts';
import { isSimulated } from './sim-routing.ts';

export const now = (): Instant => {
  const r = instant(Date.now());
  if (!r.ok) throw new Error('clock returned an invalid instant');
  return r.value;
};

export const paymentStub = (env: Env, id: string): DurableObjectStub<PaymentObject> =>
  env.PAYMENTS.get(env.PAYMENTS.idFromName(id));

/** Routes each call to the payment's own Durable Object (id derived from the payment id). */
function payments(env: Env): PaymentService {
  return {
    authorize: (cmd) => paymentStub(env, cmd.paymentId).authorize(cmd),
    get: (id: PaymentId) => paymentStub(env, id).get(id),
    capture: (id, amount, key) => paymentStub(env, id).capture(id, amount, key),
    void: (id, key) => paymentStub(env, id).void(id, key),
    refund: (id, amount, key) => paymentStub(env, id).refund(id, amount, key),
    async applyEvent(event) {
      const ref = event.payment?.providerRef ?? event.refund?.providerPaymentRef ?? event.resyncRef;
      const id = ref === null ? null : await env.INDEX.get(refKey(event.provider, ref));
      if (id === null) return err({ kind: 'not_found' });
      return paymentStub(env, id).applyEvent(event);
    },
  };
}

/** Whether a provider's traffic goes to a simulator in this deployment. */
export function simulatedProvider(env: Env, provider: string): boolean {
  const c = CONNECTORS.find((x) => x.id === provider);
  const ctx = c === undefined ? null : contextFromEnv(env, c);
  return ctx !== null && isSimulated(ctx.baseUrl);
}

/**
 * Where webhooks are addressed: the public origin when set (Square signs the exact URL), otherwise a
 * fixed internal origin that the simulators and the gateway agree on.
 */
export const webhookOrigin = (env: Env): string =>
  env.PUBLIC_ORIGIN === undefined || env.PUBLIC_ORIGIN === ''
    ? 'https://payments.sim.internal'
    : env.PUBLIC_ORIGIN;

export type Handler = (request: Request) => Promise<Response>;

/**
 * Config parsing and gateway construction, once per isolate (env is stable for an isolate's life;
 * changing a secret deploys a new isolate). Never per request: that cost is paid at every TPS.
 */
export const gatewayFor = memoizeByObject((env: Env): Handler => {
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
  const staticWebhookSecrets: Record<string, readonly SecretValue[]> = {};
  for (const t of bootstrapTenants(keys.value)) {
    for (const p of routingFromEnv(env.ROUTING))
      staticWebhookSecrets[`${t}:${p}`] = webhookSecretsFromEnv(env, p);
  }
  return createGateway({
    payments: payments(env),
    tenants: workerTenants({
      pepper: new SecretValue(pepper),
      kv: env.INDEX,
      staticKeys: keys.value,
      staticWebhookSecrets,
      simulated: (provider) => simulatedProvider(env, provider),
      now,
    }),
    now,
    logger: consoleLogger,
    publicOrigin: env.PUBLIC_ORIGIN === undefined || env.PUBLIC_ORIGIN === '' ? null : env.PUBLIC_ORIGIN,
    maxInFlight: DEFAULT_MAX_IN_FLIGHT,
    timeline: (id) => paymentStub(env, id).timeline(),
  });
});
