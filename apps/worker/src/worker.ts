import { err, instant, SecretValue, type Instant, type PaymentId } from '@payment/core';
import { consoleLogger } from '@payment/connector-kit';
import { createGateway, staticTenants, type PaymentService } from '@payment/gateway';
import { apiKeysFromEnv, bootstrapTenants, envString, webhookSecretsFromEnv } from './config.ts';
import type { Env } from './env.ts';
import { refKey } from './payment-object.ts';
import { routingFromEnv } from './runtime.ts';

export { PaymentObject } from './payment-object.ts';

const now = (): Instant => {
  const r = instant(Date.now());
  if (!r.ok) throw new Error('clock returned an invalid instant');
  return r.value;
};

/** Routes each call to the payment's own Durable Object (id derived from the payment id). */
function payments(env: Env): PaymentService {
  const stub = (id: PaymentId) => env.PAYMENTS.get(env.PAYMENTS.idFromName(id));
  return {
    authorize: (cmd) => stub(cmd.paymentId).authorize(cmd),
    get: (id) => stub(id).get(id),
    capture: (id, amount, key) => stub(id).capture(id, amount, key),
    void: (id, key) => stub(id).void(id, key),
    refund: (id, amount, key) => stub(id).refund(id, amount, key),
    async applyEvent(event) {
      const ref = event.payment?.providerRef ?? event.refund?.providerPaymentRef ?? event.resyncRef;
      const id = ref === null ? null : await env.INDEX.get(refKey(event.provider, ref));
      if (id === null) return err({ kind: 'not_found' });
      // `id` came from our own index; idFromName accepts any string.
      return env.PAYMENTS.get(env.PAYMENTS.idFromName(id)).applyEvent(event);
    },
  };
}

export default {
  async fetch(request, env): Promise<Response> {
    const keys = apiKeysFromEnv(envString(env, 'BOOTSTRAP_API_KEYS'));
    const pepper = envString(env, 'API_KEY_PEPPER');
    if (!keys.ok || pepper === null) {
      consoleLogger.log('error', 'configuration invalid', {
        reason: keys.ok ? 'API_KEY_PEPPER missing' : keys.error,
      });
      return new Response(
        JSON.stringify({ error: { type: 'internal', message: 'gateway is not configured' } }),
        { status: 500 },
      );
    }
    const tenants = bootstrapTenants(keys.value);
    const webhookSecrets: Record<string, readonly SecretValue[]> = {};
    for (const t of tenants) {
      for (const p of routingFromEnv(env.ROUTING))
        webhookSecrets[`${t}:${p}`] = webhookSecretsFromEnv(env, p);
    }
    const handle = createGateway({
      payments: payments(env),
      tenants: staticTenants({ pepper: new SecretValue(pepper), apiKeys: keys.value, webhookSecrets, now }),
      now,
      logger: consoleLogger,
      publicOrigin: env.PUBLIC_ORIGIN === undefined || env.PUBLIC_ORIGIN === '' ? null : env.PUBLIC_ORIGIN,
    });
    return handle(request);
  },
} satisfies ExportedHandler<Env>;
