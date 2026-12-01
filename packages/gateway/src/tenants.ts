import { parseTenantId, type Instant, type ProviderId, type SecretValue, type TenantId } from '@payment/core';
import { verifyApiKey, type ApiKeyRecord } from '@payment/security';
import type { TenantDirectory } from './ports.ts';

export interface StaticTenantConfig {
  readonly pepper: SecretValue;
  readonly apiKeys: readonly ApiKeyRecord[];
  /** `${tenantId}:${providerId}` -> active webhook secrets. */
  readonly webhookSecrets: Readonly<Record<string, readonly SecretValue[]>>;
  readonly now: () => Instant;
}

/** Config-backed directory (bootstrap tenant from env, tests). A D1-backed one replaces it for many tenants. */
export function staticTenants(c: StaticTenantConfig): TenantDirectory {
  const byId = new Map(c.apiKeys.map((k) => [k.keyId, k]));
  const tenants = new Set<string>(c.apiKeys.map((k) => k.tenantId));
  return {
    async authenticate(authorization) {
      const presented = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
      if (presented === undefined) return null;
      const r = await verifyApiKey(
        c.pepper,
        presented,
        (id) => Promise.resolve(byId.get(id) ?? null),
        c.now(),
      );
      return r.ok ? r.value.tenantId : null;
    },
    webhookTenant(raw) {
      const t = parseTenantId(raw);
      return Promise.resolve(t.ok && tenants.has(t.value) ? t.value : null);
    },
    webhookSecrets(tenant: TenantId, provider: ProviderId) {
      return Promise.resolve(c.webhookSecrets[`${tenant}:${provider}`] ?? []);
    },
  };
}
