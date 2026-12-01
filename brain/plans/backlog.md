# Feature backlog

Gaps found by comparing the repo (2026-12-02) with our references: Hyperswitch (orchestrator features), ADR 0002-0004 (what we decided but haven't built), and pstack/noodle (repo/agent tooling). Tiers: **Now** = unblocks real use, **Next** = makes it a credible orchestrator, **Later** = depth.

Each item names its reference so an agent can find the reasoning. When you build one, move it to `roadmap.md` as ✅.

## 1. Payments

| Tier  | Feature                                                                        | Why / reference                                            |
| ----- | ------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Now   | 3DS return flow: `POST /v1/payments/:id/complete` after redirect               | `requires_action` exists but nothing resumes it (ADR 0001) |
| Now   | Auth expiry: move `authorized` → `expired` (Stripe ~7d, Square `delay_action`) | status exists, nothing drives it; DO alarm can             |
| Now   | Sandbox smoke suite + recorded contract fixtures                               | fixtures are doc-derived; ⚠️ items in `docs/providers/*`   |
| Now   | Stripe ambiguous-create recovery via `metadata[attempt_id]` search             | Stripe caches 500s (`codebase/orchestrator-rules`)         |
| Next  | Customers + saved payment methods (vault)                                      | Hyperswitch locker; enables recurring and real failover    |
| Next  | Network tokens / multi-PSP tokens                                              | failover today needs a token per provider                  |
| Next  | Recurring / stored credentials (CIT/MIT), subscriptions                        | Hyperswitch mandates                                       |
| Next  | Disputes / chargebacks (webhooks, evidence submission)                         | Hyperswitch dispute flows; ADR 0004 §8 evidence            |
| Next  | Incremental authorization, multiple partial captures per provider              | Hyperswitch flows                                          |
| Later | Payouts                                                                        | Hyperswitch payouts                                        |
| Later | Wallets (Apple/Google Pay), bank debits (ACH/SEPA), BNPL, local methods        | payment-method coverage                                    |
| Later | Multi-currency presentment / FX                                                | `currencies` capability is the hook                        |

## 2. Routing & resilience

| Tier  | Feature                                                                      | Why / reference                                                  |
| ----- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Next  | Per-provider health + circuit breaker (skip a failing PSP before calling it) | original plan (Resilience4j equivalent)                          |
| Next  | Rule-based routing (currency, amount, BIN/country, tenant rules)             | Hyperswitch routing; today: static ordered list                  |
| Later | Success-rate / cost-based (adaptive) routing                                 | Hyperswitch "intelligent routing"                                |
| Later | Soft-decline retry on another PSP (only for decline codes proven safe)       | Hyperswitch step-up retries; needs the TLA+ model extended first |

## 3. Tenancy, keys, admin (ADR 0002 / 0003)

| Tier  | Feature                                                                  | Why / reference                            |
| ----- | ------------------------------------------------------------------------ | ------------------------------------------ |
| Now   | D1-backed tenant directory: tenants, API keys, provider accounts         | replaces `staticTenants` + env bootstrap   |
| Now   | Provider credentials sealed with `@payment/security` and actually used   | envelope code exists, not wired            |
| Next  | Admin API: create tenant, issue/rotate/revoke keys, add provider account | ADR 0002/0003                              |
| Next  | API key scopes enforced (`payments:write`, `refunds`, `read`)            | scopes are stored but unchecked            |
| Next  | Credential rotation flow: PENDING → probe → ACTIVE, 401 fallback         | ADR 0003 §3                                |
| Next  | KEK rewrap job + metrics (rows per KEK version)                          | ADR 0003 §1                                |
| Next  | Audit log (who changed what; never secret values)                        | ADR 0003 §6                                |
| Next  | **Outbound merchant webhooks**, signed with rotation overlap             | ADR 0003 §5; merchants currently must poll |
| Later | KMS adapters: AWS KMS / GCP KMS / Vault                                  | `KeyManagementService` port exists         |
| Later | Per-tenant rate limits                                                   | abuse + fairness                           |

## 4. Agentic commerce (ADR 0004)

| Tier  | Feature                                                                                   | Why / reference                  |
| ----- | ----------------------------------------------------------------------------------------- | -------------------------------- |
| Now   | Agent registry (`AgentPrincipal`, keys/JWKS, status) + RFC 9421 request verification      | control 1                        |
| Now   | ACP delegated-payment endpoint: allowance → `Mandate`, reserve in a mandate DO            | control 2; ledger exists in core |
| Now   | Wire `evaluateAgentPayment` into the gateway; step-up returns `requires_action(approval)` | controls 3-4                     |
| Next  | Consumer approval flow (cart mandate) to satisfy a step-up                                | control 4                        |
| Next  | MCP server exposing create/get/refund-request tools to agents                             | ADR 0004 §3                      |
| Next  | Evidence store (signed artefacts, request signatures) linked to payments                  | control 8                        |
| Later | AP2 adapter (intent/cart/payment mandates)                                                | second protocol, proves the port |
| Later | Card-testing heuristics, agent rate limits                                                | control 9                        |
| Later | PSP agent indicators (`ProviderCapabilities.agentIndicators`)                             | control 5                        |

## 5. Data, ops, observability

| Tier  | Feature                                                                          | Why / reference                                         |
| ----- | -------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Now   | Payment event timeline (every status change, provider call, webhook) per payment | debugging + disputes; today only current state          |
| Next  | Listing/search API (D1 read model): payments by tenant, status, date             | DO per payment can't be listed                          |
| Next  | Webhook dead-letter + replay tool (Queues)                                       | events for unknown payments are only retried by the PSP |
| Next  | Metrics + alerts: auth rate per PSP, unknown count, reconcile backlog            | operability                                             |
| Later | Settlement-file reconciliation (provider payouts vs our ledger)                  | real reconciliation                                     |
| Later | Double-entry ledger (balances, fees)                                             | "next experiments" in the original plan                 |

## 6. Interfaces

| Tier  | Feature                                                               | Why / reference               |
| ----- | --------------------------------------------------------------------- | ----------------------------- |
| Next  | OpenAPI spec generated from the zod schemas + typed client SDK        | external developers           |
| Next  | Demo checkout page (Stripe Elements / Frames / Square SDK in sandbox) | the backend is API-only       |
| Next  | Ops dashboard (payments, timelines, capture/refund buttons)           | watch failover/reconcile live |
| Later | Hosted payment page (white-label, per-tenant branding)                | ADR 0002 white-label          |

## 7. Repo & agent tooling (pstack / noodle)

| Tier  | Feature                                                                                 | Why / reference                      |
| ----- | --------------------------------------------------------------------------------------- | ------------------------------------ |
| Now   | Branch protection on `main` (CI required, CODEOWNERS review)                            | protected areas exist only on paper  |
| Now   | CI deploy pipeline: staging Worker on merge, prod on tag                                | deploy is manual                     |
| Next  | `pnpm new:connector <id>` generator (folder + registry line + contract test stub)       | add-connector playbook               |
| Next  | `verify-payment` skill: run a payment against the simulator/sandbox and read the result | "prove it on the real thing"         |
| Next  | Worker integration tests (`@cloudflare/vitest-pool-workers`)                            | Worker verified manually only        |
| Next  | Structural test: packages export only `.` / `./testing`; dependency direction enforced  | architecture as a test               |
| Later | Mutation testing on core (Stryker)                                                      | proves tests catch bugs              |
| Later | Extend the TLA+ model: captures/refunds, soft-decline retries                           | before building §2 retries           |
| Later | More connectors: Adyen, Braintree, PayPal, Worldpay                                     | proves "provider #4 touches no core" |
