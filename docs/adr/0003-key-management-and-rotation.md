# ADR 0003 — Key management & rotation

- Status: Accepted
- Date: 2026-12-01

## Context

A payment platform handles several kinds of secrets, each with a different direction, owner and rotation story. Rotation must not cause downtime. A leaked database dump must not expose usable secrets. Secrets must never appear in logs.

## Secret inventory

| #   | Secret                                                                    | Direction              | Owner      | Stored as                          | Rotation                                                |
| --- | ------------------------------------------------------------------------- | ---------------------- | ---------- | ---------------------------------- | ------------------------------------------------------- |
| 1   | **Tenant API keys**                                                       | inbound (tenant → us)  | us         | **hash only**                      | create new → overlap → revoke old                       |
| 2   | **Provider API credentials** (Stripe `sk_`, CKO `sk_sbox_`, Square token) | outbound (us → PSP)    | tenant/PSP | **envelope-encrypted**             | versioned; new version active, old kept until confirmed |
| 3   | **Inbound webhook signing secrets** (`whsec_`, CKO key, Square key)       | inbound (PSP → us)     | PSP        | envelope-encrypted                 | **multiple active**; verify against any                 |
| 4   | **Outbound merchant-webhook signing secrets**                             | outbound (us → tenant) | us         | envelope-encrypted                 | **sign with all active** during overlap                 |
| 5   | **Key-encryption keys (KEK)**                                             | internal               | operator   | in the KMS (or env for `LocalKms`) | versioned; re-wrap job                                  |
| 6   | Admin/operator keys                                                       | inbound                | operator   | hash only                          | same as #1                                              |

## Decisions

### 1. Envelope encryption via a `KeyManagementService` port

- Each stored secret gets a random **DEK**. The secret is encrypted with AES-256-GCM, with AAD = `tenantId|purpose|recordId`, so ciphertext can't be swapped between rows.
- The DEK is **wrapped** by a KEK from `KeyManagementService.wrap(kekId, dek)`. The row stores `{ciphertext, iv, wrappedDek, kekId, kekVersion}`.
- `LocalKms`: KEKs come from env (`KMS_LOCAL_KEYS=v1:<b64>,v2:<b64>`, `KMS_LOCAL_ACTIVE=v2`). In production, adopters plug in AWS KMS, GCP KMS or Vault. On Cloudflare, KEKs are `wrangler secret`s.
- **KEK rotation**: add v2 and make it active, so new writes use v2. A background **re-wrap job** unwraps each DEK with the old KEK and wraps it with v2. Only the small DEK is rewrapped, never the payload. Retire v1 once no rows reference it, which a metrics gauge tracks.

### 2. Tenant API keys (inbound)

- Format: `<prefix>_<env>_<keyId>_<secret>`, e.g. `pk_test_01JF…_9xQ…`. The `keyId` is public and indexed. The secret is 32 random bytes in base62.
- Stored value: `HMAC-SHA256(pepper, secret)`, where the pepper comes from the KMS. Comparison is constant-time. The plaintext is shown **once** at creation.
- Fields: `scopes`, `status (ACTIVE | EXPIRING | REVOKED)`, `expiresAt`, `lastUsedAt`, `createdBy`.
- **Rotation**: `POST /admin/v1/tenants/{id}/api-keys/{keyId}/rotate` creates the new key and sets the old one to `EXPIRING` with a grace period (default 24h, configurable). A scheduled job revokes it after that.
- **Emergency revoke**: immediate, no grace period.

### 3. Provider credentials (outbound)

- `provider_credentials(tenant_id, provider_account_id, version, status ACTIVE|PREVIOUS|RETIRED, encrypted…)`.
- Adapters never read env or DB directly. They call `CredentialResolver.current(providerAccountId)`, which is cached with a short TTL (e.g. 60s) and evicted on a rotation event. That is why rotation needs no restart.
- **Rotation flow**:
  1. Store the new version as `PENDING`.
  2. Run a **probe call**, i.e. the cheapest authenticated GET for that provider.
  3. If the probe passes, promote to `ACTIVE` and mark the old one `PREVIOUS`.
  4. If live calls get a 401 within the overlap window, fall back to `PREVIOUS` once and alert.
  5. Retire `PREVIOUS` after the window.
- Credentials can be written but **never read back** through any API.

### 4. Inbound webhook secrets

- Each `WebhookEndpoint` holds a **list** of active secrets. Verifiers try each one, which matches how Stripe sends several `v1` signatures during its own rotation.
- Adding a secret is immediate. Removing the old one waits until the PSP confirms it has switched.
- Checkout.com has no timestamp in its signature, so **event-id dedupe** is the replay defence there. For Stripe we also enforce the 5-minute timestamp tolerance.

### 5. Outbound merchant webhooks (we sign)

- Header `<Brand>-Signature: t=<ts>,v1=<hmac>[,v1=<hmac-with-next-secret>]` with HMAC-SHA256 over `t.body`. This is the same scheme as Stripe's, so tenants already know it.
- During rotation **both secrets sign**. The tenant switches whenever they're ready, and we then retire the old one.

### 6. Hygiene

- A log redaction filter (Logback) masks known secret patterns: `sk_*`, `whsec_*`, `Bearer …`, and our own key prefix.
- Secrets are held in `SecretValue` wrappers whose `toString()` returns `***`, and they are never serialised.
- Every create, rotate, revoke or credential write goes to the `audit_log` with the actor, the target and the old/new version. Secret values are never recorded.
- Metrics: keys expiring within N days, rows per KEK version, credential fallbacks used.

## Consequences

- A dump of the database alone is useless without the KMS.
- Rotations are online and testable. Each flow gets an integration test: rotate, overlap, retire.
- More moving parts than env vars. For the playground, `.env` seeds a bootstrap tenant, which goes through the same encryption path.
