# ADR 0002 — White-label skeleton: multi-tenancy & extension points

- Status: Accepted
- Date: 2026-12-01

## Context

This repo is meant to be a **skeleton** that others adopt as a white-label payment orchestration layer. An adopter (the _operator_) runs it for many _tenants_ (merchants or brands). Each tenant has its own provider accounts, credentials, routing rules and API keys. Adopters must be able to add providers, swap infrastructure such as the KMS, DB or queue, and rebrand without forking the core.

## Decision

### Tenancy model

```
Operator (one deployment)
 └── Tenant (merchant/brand)            tenant_id on every row
      ├── ApiKey[]                       inbound auth to our API (see ADR 0003)
      ├── ProviderAccount[]              (provider, credentials ref, capabilities overrides, enabled)
      │     └── WebhookEndpoint          /webhooks/{provider}/{endpointId}, its own signing secrets
      ├── RoutingPolicy                  ordered rules: currency/amount/method → provider accounts
      └── MerchantWebhook[]              where WE notify the tenant (signed, ADR 0003)
```

- **Isolation**: every table has `tenant_id`. Repositories require a `TenantContext`, so there are no unscoped queries. Postgres Row-Level Security is an optional later hardening step.
- **The tenant is resolved from the API key**, never from a header the client controls.
- **Provider webhooks** are routed per `ProviderAccount` via an opaque `endpointId`. That id selects the tenant and the signing secret before verification.

### Extension points (ports). Each has a default implementation that adopters can replace.

| Port                                          | Default                                     | Swap for                        |
| --------------------------------------------- | ------------------------------------------- | ------------------------------- |
| `PaymentProviderAdapter`                      | stripe / checkout / square modules          | any PSP or bank                 |
| `KeyManagementService`                        | `LocalKms` (versioned master keys from env) | AWS KMS, GCP KMS, Vault Transit |
| `CredentialStore`                             | Postgres, envelope-encrypted                | Vault KV, AWS Secrets Manager   |
| `EventPublisher` (merchant webhooks / outbox) | DB outbox + HTTP poster                     | Kafka, SQS, Cloudflare Queues   |
| `RoutingPolicy`                               | rule-based from tenant config               | cost/latency-based              |
| `Clock`, `IdGenerator`                        | system / UUIDv7                             | test fakes                      |

### Branding / white-label surface

- No brand names in packages or code. The root package is neutral (`payment.*`).
- Service name, API key prefix (`<prefix>_live_…`), webhook header names (`<Brand>-Signature`) and the public base URL all come from `platform.*` config.
- The public API is versioned (`/v1`) and documented with OpenAPI, so adopters can publish it under their own brand.

### Admin plane

A separate `/admin/v1` API, authorized with operator-scoped keys, manages tenants, provider accounts, credentials (write-only, never readable back), key rotation and routing policies. Every admin action is written to an append-only `audit_log`.

## Consequences

- Every service and repository signature carries `TenantContext`. That is a small cost for clear isolation.
- Provider credentials are no longer static env vars. They're per-tenant data resolved at call time, which is what makes rotation without a restart possible (ADR 0003).
- For local dev and the playground, a bootstrap tenant is seeded from `.env` so a single user can get started quickly.
