import { z } from 'zod';
import { SecretValue } from '@payment/core';
import { consoleLogger, FetchTransport, parseJson } from '@payment/connector-kit';
import { readBody } from '@payment/gateway';
import { createDemoSession, DEMO_TTL_SECONDS } from './demo-tenants.ts';
import type { Env } from './env.ts';
import { now } from './gateway.ts';
import { routingFromEnv } from './runtime.ts';

const TURNSTILE_VERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SessionBody = z.object({ turnstile_token: z.string().max(4096).optional() });
const Siteverify = z.object({ success: z.boolean() });

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

const fail = (status: number, type: string, message: string): Response =>
  json(status, { error: { type, message } }, status === 429 ? { 'retry-after': '60' } : {});

export const clientIp = (request: Request): string => request.headers.get('cf-connecting-ip') ?? 'local';

/** Allowed by the rate limit binding, when one is configured (local dev and tests have none). */
export async function allowed(limit: RateLimit | undefined, key: string): Promise<boolean> {
  return limit === undefined ? true : (await limit.limit({ key })).success;
}

/** Turnstile check, when a secret is configured. Network IO through the transport like every call. */
async function human(env: Env, token: string | undefined, ip: string): Promise<boolean> {
  const secret = env.TURNSTILE_SECRET;
  if (secret === undefined || secret === '') return true;
  if (token === undefined) return false;
  const body = new URLSearchParams({ secret, response: token, remoteip: ip }).toString();
  const r = await new FetchTransport().send(
    {
      method: 'POST',
      url: TURNSTILE_VERIFY,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    },
    5_000,
  );
  if (r.kind !== 'response') return false;
  const parsed = parseJson(r.response.body, Siteverify);
  return parsed.ok && parsed.value.success;
}

/**
 * `/demo/*`: what the public demo page needs before it has an API key.
 *   GET  /demo/config   the Turnstile site key (null when off) and the failover order
 *   POST /demo/session  a fresh sandbox tenant + API key, valid for DEMO_TTL
 */
export async function demo(request: Request, env: Env, path: readonly string[]): Promise<Response> {
  if (path[1] === 'config' && request.method === 'GET') {
    const siteKey =
      env.TURNSTILE_SITE_KEY === undefined || env.TURNSTILE_SITE_KEY === '' ? null : env.TURNSTILE_SITE_KEY;
    return json(200, { turnstile_site_key: siteKey, providers: routingFromEnv(env.ROUTING) });
  }
  if (path[1] !== 'session' || request.method !== 'POST') return fail(404, 'not_found', 'route not found');

  const ip = clientIp(request);
  if (!(await allowed(env.SESSION_LIMIT, ip)))
    return fail(429, 'rate_limited', 'too many sandboxes from this address; try again in a minute');
  const text = await readBody(request, 8 * 1024);
  if (!text.ok) return fail(413, 'too_large', 'request body is too large');
  const body = parseJson(text.value === '' ? '{}' : text.value, SessionBody);
  if (!body.ok) return fail(400, 'invalid_request', body.error);
  if (!(await human(env, body.value.turnstile_token, ip)))
    return fail(403, 'challenge_failed', 'the human check did not pass');
  const pepper = env.API_KEY_PEPPER;
  if (pepper === undefined || pepper === '') return fail(500, 'internal', 'gateway is not configured');

  const session = await createDemoSession(new SecretValue(pepper), env.INDEX, now());
  if (session === null) return fail(500, 'internal', 'sandbox could not be created');
  consoleLogger.log('info', 'demo session', { tenant: session.tenant });
  return json(201, {
    tenant: session.tenant,
    api_key: session.apiKey.reveal(),
    expires_at: new Date(session.expiresAt).toISOString(),
    ttl_seconds: DEMO_TTL_SECONDS,
  });
}
