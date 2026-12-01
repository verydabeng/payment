# payment

A white-label **payment orchestration skeleton**: one canonical, ISO-aligned payment API in front of many providers (starting with Stripe, Checkout.com and Square), with controls for consumer shopping agents. It runs on Cloudflare Workers.

The repo is built to be extended by many people and AI agents at once. Correctness is enforced mechanically (strict types, custom lint rules proven by fixtures, a rule table, one `verify` gate), so changes from internal users working with AI are safe by construction. Inspired by [pstack / poteto-mode](https://github.com/cursor/plugins/tree/main/pstack), [noodle](https://github.com/poteto/noodle) and, for payment architecture, [Hyperswitch](https://github.com/juspay/hyperswitch).

## Quick start

```bash
pnpm install       # also installs git hooks (.githooks)
pnpm verify        # format + typecheck + lint + tests: the one gate
```

Run the gateway locally on the Workers runtime, keyless, against the built-in Stripe simulator:

```bash
pnpm keys:issue tenant_dev test > /tmp/keys   # prints a pepper + hashed key record + your API key (once)
grep -E '^(API_KEY_PEPPER|BOOTSTRAP_API_KEYS)=' /tmp/keys > apps/worker/.dev.vars
pnpm dev                                       # wrangler dev on http://localhost:8787
curl -X POST localhost:8787/v1/payments -H "authorization: Bearer pk_test_…" -H 'idempotency-key: order-1' \
  -d '{"amount":"25.00","currency":"USD","capture_method":"manual","reference":"order-1","payment_tokens":{"stripe":"pm_card_visa"}}'
```

Simulator tokens: `pm_card_visa`, `pm_card_chargeDeclinedInsufficientFunds`, `pm_card_authenticationRequired`, `pm_sim_timeout_after_processing`, `pm_sim_unreachable`. For a real sandbox, set `STRIPE_BASE_URL` to `https://api.stripe.com` and add `STRIPE_SECRET_KEY` (see `.env.example`).

## Architecture

```
HTTP (gateway) ─▶ Durable Object per payment ─▶ Orchestrator ─▶ Connector flows ─▶ HttpTransport ─▶ PSP
                   single writer, alarms         retries, failover   build/parse        timeout, classify
                                                 reconciliation      (Stripe/CKO/Square)
core: Money (bigint, ISO 4217) · lifecycle (ISO 20022) · Outcome taxonomy · Payment aggregate · Mandates/policy
```

Proven properties: no double charge across providers (`models/PaymentLifecycle.tla`, `pnpm verify:model`), webhook order never matters, and refunds and mandates never overspend (fast-check).

## Where things are

| Path                                                 | What                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md`                                          | How to work here, and the **rule table** (every rule, and what enforces it)                                                                                                                                                                                         |
| `brain/`                                             | Shared memory: gotchas, learnings, plans                                                                                                                                                                                                                            |
| `.agents/skills/`                                    | Playbooks for recurring tasks (also exposed as `.claude/skills`)                                                                                                                                                                                                    |
| `docs/adr/`                                          | Decisions: [canonical model](docs/adr/0001-canonical-payment-model.md) · [white-label tenancy](docs/adr/0002-white-label-multi-tenancy.md) · [key management](docs/adr/0003-key-management-and-rotation.md) · [agentic commerce](docs/adr/0004-agentic-commerce.md) |
| `docs/providers/`                                    | Provider spec analysis and [comparison](docs/providers/comparison.md)                                                                                                                                                                                               |
| `packages/`, `apps/worker`                           | core · connector-kit · connectors · orchestrator · security · gateway · Cloudflare Worker: see `brain/plans/roadmap.md`                                                                                                                                             |
| `tools/eslint-plugin-payment`, `tools/lint-fixtures` | Repo-specific lint rules and the fixtures proving they fire                                                                                                                                                                                                         |
