import { consoleLogger, inBatches } from '@payment/connector-kit';
import { capacityReached, isDailyLimit } from './capacity.ts';
import { allowed, clientIp, demo } from './demo.ts';
import type { Env } from './env.ts';
import { gatewayFor, paymentStub } from './gateway.ts';
import { WATCH_PREFIX } from './projection.ts';

export { PaymentObject } from './payment-object.ts';
export { SimulatorObject } from './sim-object.ts';

/** Watched payments poked per cron run, and how many at once (subrequest limits). */
const SWEEP_PAGE = 500;
const SWEEP_CONCURRENCY = 25;
const SWEEP_CURSOR = 'sweep:cursor';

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
    paymentStub(env, k.name.slice(WATCH_PREFIX.length)).heal(),
  );
  // Only touch the cursor when it changes: on the free plan every KV write and delete is budgeted.
  if (!page.list_complete) await env.INDEX.put(SWEEP_CURSOR, page.cursor, { expirationTtl: 86_400 });
  else if (cursor !== null) await env.INDEX.delete(SWEEP_CURSOR);
  consoleLogger.log('info', 'sweep', { poked: page.keys.length, complete: page.list_complete });
}

const rateLimited = (): Response =>
  new Response(JSON.stringify({ error: { type: 'rate_limited', message: 'too many requests; slow down' } }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '60' },
  });

/**
 * Static assets (the demo page) are served before this runs. Here: `/demo/*` for sandboxes, `/v1/*`
 * (rate limited per client IP) and `/webhooks/*` to the gateway.
 */
async function fetchHandler(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname.split('/').filter(Boolean);
  try {
    if (path[0] === 'demo') return await demo(request, env, path);
    if (path[0] === 'v1' && !(await allowed(env.API_LIMIT, clientIp(request)))) return rateLimited();
    return await gatewayFor(env)(request);
  } catch (e) {
    if (isDailyLimit(e)) return capacityReached(Date.now());
    throw e;
  }
}

export default {
  fetch: fetchHandler,
  scheduled(_controller, env, ctx): void {
    ctx.waitUntil(sweep(env));
  },
} satisfies ExportedHandler<Env>;
