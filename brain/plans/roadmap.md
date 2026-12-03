# Roadmap

Status as of 2026-12-03. ✅ = done and verified (`pnpm verify`, plus a run on the real runtime where relevant).

1. ✅ Spec analysis + ADRs 0001-0006 (`docs/`)
2. ✅ Foundation: strict TS workspace, guardrails with fixtures, rule table, hooks, CI, brain, skills; no inline eslint-disable; imports-first
3. ✅ Core: Money, ids, lifecycle, Outcome, Payment aggregate, property tests; TLA+ models (`pnpm verify:model`, CI job)
4. ✅ connector-kit: six flows, transport classification, contract-test kit, redacting logger
5. ✅ Stripe + keyless simulator; ✅ Checkout.com and Square built from the add-connector playbook (it surfaced `resyncRef` for delta webhooks)
6. ✅ Orchestrator: persist-before-send, same-key retries, safe failover, reconciliation, webhook application
7. ✅ Security: envelope encryption + KEK rewrap, hashed API keys with rotation
8. ✅ Gateway HTTP API + Cloudflare Worker (DO per payment, KV index, alarms). Verified locally with `wrangler dev`
9. ✅ Agentic core: mandate ledger + policy engine with step-up
10. ✅ Hardening (ADR 0006, `plans/hardening`): crash recovery (write-ahead intent + alarm, bounded self-healing, auth-expiry wake-up, cron sweep), scalability lint rules, I/O/CPU/bundle/dependency budgets, circuit breaker + load shedding, chaos test

## Next

- **Deploy** (needs the user's go-ahead): `wrangler kv namespace create INDEX`, put the id in `apps/worker/wrangler.jsonc`, `wrangler secret put` for API_KEY_PEPPER / BOOTSTRAP_API_KEYS, then `wrangler deploy` with a route on a verydabeng.com subdomain.
- **Sandbox smoke tests**, once the user's keys are in `.env`: replace contract fixtures with recorded responses and clear the ⚠️ items in `docs/providers/*.md`.
- **Agent surface (ADR 0004)**: ACP delegated-payment endpoints (mandate from allowance), RFC 9421 agent signature verification, MCP server, and mandate storage in its own DO.
- **Multi-tenant directory** (ADR 0002): D1-backed tenants, API keys and provider accounts with credentials sealed by `@payment/security`. Replaces `staticTenants` and the env-based bootstrap.
- Stripe ambiguous-create recovery via metadata search (see `codebase/orchestrator-rules`).
- Hardening leftovers: `requires_action` expiry, a real load run, dashboards (see `plans/hardening`).
- `new:connector` generator; a `verify-payment` skill.
