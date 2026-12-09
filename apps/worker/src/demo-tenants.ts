import { z } from 'zod';
import {
  instant,
  later,
  parseTenantId,
  SecretValue,
  type Instant,
  type ProviderId,
  type TenantId,
} from '@payment/core';
import { hmacSha256Hex, parseJson } from '@payment/connector-kit';
import type { TenantDirectory } from '@payment/gateway';
import { issueApiKey, verifyApiKey, type ApiKeyRecord } from '@payment/security';

/**
 * Tenants for the public demo. Each visitor gets a sandbox tenant (`demo_<random>`) with its own API key
 * and its own simulated providers, both gone after DEMO_TTL. The bootstrap tenant from env still works.
 * Records live in KV with a TTL, so an abandoned sandbox cleans itself up.
 */
export const DEMO_TTL_SECONDS = 86_400;
const DEMO_TTL_MS = DEMO_TTL_SECONDS * 1000;
const apiKeyKey = (keyId: string): string => `apikey:${keyId}`;
const tenantKey = (tenant: string): string => `tenant:${tenant}`;

/**
 * The secret a tenant's simulated provider signs webhooks with. Derived from the pepper, so the
 * simulator and the gateway agree without storing it; never offered for a real provider.
 */
export const simWebhookSecret = (pepper: string, tenant: string, provider: string): Promise<string> =>
  hmacSha256Hex(pepper, `sim-webhook:${tenant}:${provider}`);

const StoredKey = z.object({
  keyId: z.string().max(64),
  tenantId: z.string().max(64),
  env: z.enum(['test', 'live']),
  hash: z.string().max(256),
  scopes: z.array(z.string().max(64)).max(16),
  status: z.enum(['active', 'expiring', 'revoked']),
  expiresAt: z.number().nullable(),
});

function fromStored(raw: string): ApiKeyRecord | null {
  const parsed = parseJson(raw, StoredKey);
  if (!parsed.ok) return null;
  const tenantId = parseTenantId(parsed.value.tenantId);
  const expiresAt = parsed.value.expiresAt === null ? null : instant(parsed.value.expiresAt);
  if (!tenantId.ok || (expiresAt !== null && !expiresAt.ok)) return null;
  return { ...parsed.value, tenantId: tenantId.value, expiresAt: expiresAt?.value ?? null };
}

/** The KV operations tenants need (KVNamespace satisfies it; tests pass a Map-backed fake). */
export interface TenantKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}

export interface DirectoryConfig {
  readonly pepper: SecretValue;
  readonly kv: TenantKv;
  /** Keys from env (`BOOTSTRAP_API_KEYS`), for the operator's own tenant. */
  readonly staticKeys: readonly ApiKeyRecord[];
  /** `${tenantId}:${providerId}` -> webhook secrets from env, for real provider endpoints. */
  readonly staticWebhookSecrets: Readonly<Record<string, readonly SecretValue[]>>;
  /** Whether a provider is served by a simulator (only then is the derived secret accepted). */
  readonly simulated: (provider: ProviderId) => boolean;
  readonly now: () => Instant;
}

export function workerTenants(c: DirectoryConfig): TenantDirectory {
  const byId = new Map(c.staticKeys.map((k) => [k.keyId, k]));
  const staticTenants = new Set<string>(c.staticKeys.map((k) => k.tenantId));
  const lookup = async (keyId: string): Promise<ApiKeyRecord | null> => {
    const own = byId.get(keyId);
    if (own !== undefined) return own;
    const raw = await c.kv.get(apiKeyKey(keyId));
    return raw === null ? null : fromStored(raw);
  };
  return {
    async authenticate(authorization) {
      const presented = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
      if (presented === undefined) return null;
      const r = await verifyApiKey(c.pepper, presented, lookup, c.now());
      return r.ok ? r.value.tenantId : null;
    },
    async webhookTenant(raw) {
      const t = parseTenantId(raw);
      if (!t.ok) return null;
      if (staticTenants.has(t.value)) return t.value;
      return (await c.kv.get(tenantKey(t.value))) === null ? null : t.value;
    },
    async webhookSecrets(tenant: TenantId, provider: ProviderId) {
      const configured = c.staticWebhookSecrets[`${tenant}:${provider}`] ?? [];
      if (!c.simulated(provider)) return configured;
      const derived = await simWebhookSecret(c.pepper.reveal(), tenant, provider);
      return [...configured, new SecretValue(derived)];
    },
  };
}

export interface DemoSession {
  readonly tenant: TenantId;
  readonly apiKey: SecretValue;
  readonly expiresAt: Instant;
}

/** A fresh sandbox tenant and its API key, both expiring after DEMO_TTL. */
export async function createDemoSession(
  pepper: SecretValue,
  kv: TenantKv,
  now: Instant,
): Promise<DemoSession | null> {
  const random = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0'));
  const tenant = parseTenantId(`demo_${random.join('')}`);
  if (!tenant.ok) return null;
  const expiresAt = later(now, DEMO_TTL_MS);
  const issued = await issueApiKey(pepper, tenant.value, 'test', ['payments']);
  const record: ApiKeyRecord = { ...issued.record, expiresAt };
  const ttl = { expirationTtl: DEMO_TTL_SECONDS };
  await Promise.all([
    kv.put(apiKeyKey(record.keyId), JSON.stringify(record), ttl),
    kv.put(tenantKey(tenant.value), '1', ttl),
  ]);
  return { tenant: tenant.value, apiKey: issued.plaintext, expiresAt };
}
