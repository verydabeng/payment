import { z } from 'zod';
import {
  err,
  instant,
  ok,
  parseTenantId,
  SecretValue,
  type Instant,
  type ProviderId,
  type Result,
  type TenantId,
} from '@payment/core';
import { parseJson, type Connector, type ConnectorContext } from '@payment/connector-kit';
import type { ApiKeyRecord } from '@payment/security';

/** camelCase connector config name -> `<ID>_<SNAKE_CASE>` env var: stripe/secretKey -> STRIPE_SECRET_KEY. */
export const envName = (provider: string, name: string): string =>
  `${provider}_${name.replace(/[A-Z]/g, (c) => `_${c}`)}`.toUpperCase();

/** Untyped env lookup for convention-named vars. Generic: adding a provider adds env vars, not code. */
export function envString(env: object, key: string): string | null {
  const v: unknown = Reflect.get(env, key);
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Build a connector context purely from conventions + the connector's declared config names. */
export function contextFromEnv(env: object, c: Connector): ConnectorContext | null {
  const baseUrl = envString(env, envName(c.id, 'baseUrl'));
  if (baseUrl === null) return null;
  const secrets: Record<string, SecretValue> = {};
  const settings: Record<string, string> = {};
  // Simulators need no real keys or account settings.
  const simDefault = baseUrl.endsWith('.sim') ? 'sim' : null;
  for (const name of c.config.secrets) {
    const v = envString(env, envName(c.id, name)) ?? simDefault;
    if (v === null) return null;
    secrets[name] = new SecretValue(v);
  }
  for (const name of c.config.settings) {
    const v = envString(env, envName(c.id, name)) ?? simDefault;
    if (v === null) return null;
    settings[name] = v;
  }
  return { baseUrl, secrets, settings };
}

export function webhookSecretsFromEnv(env: object, provider: ProviderId): readonly SecretValue[] {
  return (envString(env, envName(provider, 'webhookSecrets')) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => new SecretValue(s));
}

const ApiKeyRecords = z.array(
  z.object({
    keyId: z.string(),
    tenantId: z.string(),
    env: z.enum(['test', 'live']),
    hash: z.string(),
    scopes: z.array(z.string()),
    status: z.enum(['active', 'expiring', 'revoked']),
    expiresAt: z.number().nullable(),
  }),
);

/** BOOTSTRAP_API_KEYS holds hashes only (from `pnpm keys:issue`); never a plaintext key. */
export function apiKeysFromEnv(raw: string | null): Result<readonly ApiKeyRecord[], string> {
  if (raw === null) return ok([]);
  const parsed = parseJson(raw, ApiKeyRecords);
  if (!parsed.ok) return err(`BOOTSTRAP_API_KEYS: ${parsed.error}`);
  const out: ApiKeyRecord[] = [];
  for (const r of parsed.value) {
    const tenantId = parseTenantId(r.tenantId);
    if (!tenantId.ok) return err(`BOOTSTRAP_API_KEYS: bad tenant ${r.tenantId}`);
    const expiresAt = r.expiresAt === null ? null : instantOrNull(r.expiresAt);
    out.push({ ...r, tenantId: tenantId.value, expiresAt });
  }
  return ok(out);
}

function instantOrNull(ms: number): Instant | null {
  const r = instant(ms);
  return r.ok ? r.value : null;
}

export function bootstrapTenants(keys: readonly ApiKeyRecord[]): ReadonlySet<TenantId> {
  return new Set(keys.map((k) => k.tenantId));
}
