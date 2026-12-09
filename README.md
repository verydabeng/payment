# payment

A white-label **payment orchestration skeleton**: one canonical, ISO-aligned payment API in front of many providers (starting with Stripe, Checkout.com and Square), with controls for consumer shopping agents. It runs on Cloudflare Workers.

**Live demo: [payments.verydabeng.com](https://payments.verydabeng.com)**. Break simulated Stripe, Checkout.com and Square on purpose (refused connections, lost responses, late and duplicate webhooks) and watch each payment's timeline. No real cards or money.

The repo is built to be extended by many people and AI agents at once. Correctness is enforced mechanically (strict types, custom lint rules proven by fixtures, a rule table, one `verify` gate), so changes from internal users working with AI are safe by construction. Inspired by [pstack / poteto-mode](https://github.com/cursor/plugins/tree/main/pstack), [noodle](https://github.com/poteto/noodle) and, for payment architecture, [Hyperswitch](https://github.com/juspay/hyperswitch).

## Quick start

```bash
pnpm install       # also installs git hooks (.githooks)
pnpm verify        # format + typecheck + lint + tests: the one gate
```

Run the gateway and the demo page locally on the Workers runtime, keyless, against the built-in Stripe, Checkout.com and Square simulators (routed in that order). Open http://localhost:8787 for the demo: each browser gets its own sandbox tenant (`POST /demo/session`), runs failure scenarios and watches each payment's timeline (`GET /v1/payments/:id/timeline`). Or call the API directly:

```bash
pnpm keys:issue tenant_dev test > /tmp/keys   # prints a pepper + hashed key record + your API key (once)
grep -E '^(API_KEY_PEPPER|BOOTSTRAP_API_KEYS)=' /tmp/keys > apps/worker/.dev.vars
pnpm dev                                       # wrangler dev on http://localhost:8787
curl -X POST localhost:8787/v1/payments -H "authorization: Bearer pk_test_…" -H 'idempotency-key: order-1' \
  -d '{"amount":"25.00","currency":"USD","capture_method":"manual","reference":"order-1","payment_tokens":{"stripe":"pm_card_visa","checkout":"tok_sim_approve","square":"cnon:card-nonce-ok"}}'
```

Simulator tokens (source: `packages/connectors/src/*/simulator.ts`):

| Behaviour                              | Stripe                                    | Checkout.com                       | Square                                  |
| -------------------------------------- | ----------------------------------------- | ---------------------------------- | --------------------------------------- |
| approve                                | `pm_card_visa`                            | `tok_sim_approve`                  | `cnon:card-nonce-ok`                    |
| decline (insufficient funds)           | `pm_card_chargeDeclinedInsufficientFunds` | `tok_sim_decline`                  | `cnon:card-nonce-declined`              |
| customer action (3DS / SCA)            | `pm_card_authenticationRequired`          | `tok_sim_3ds`                      | `cnon:card-nonce-requires-verification` |
| processed, response lost (ambiguous)   | `pm_sim_timeout_after_processing`         | `tok_sim_timeout_after_processing` | `cnon:sim_timeout_after_processing`     |
| connection refused (safe to fail over) | `pm_sim_unreachable`                      | `tok_sim_unreachable`              | `cnon:sim_unreachable`                  |

Profiles (approve now, fail later): `<prefix>sim_capture_timeout` and `<prefix>sim_refund_timeout` lose the first capture or refund response; `<prefix>sim_chaotic_webhooks` sends that payment's webhooks late, twice and out of order. Prefixes: `pm_`, `tok_`, `cnon:`.

The simulators run in a Durable Object per tenant and provider (`apps/worker/src/sim-object.ts`). State is a request log replayed on start (the simulators are deterministic), and webhooks are signed and delivered to `/webhooks/<tenant>/<provider>` through an outbox and the object's alarm.

To use a real sandbox instead, point `<ID>_BASE_URL` in `apps/worker/wrangler.jsonc` at the provider and add its secrets (see `.env.example`).

## Architecture

```
HTTP (gateway) ─▶ Durable Object per payment ─▶ Orchestrator ─▶ Connector flows ─▶ GuardedTransport ─▶ PSP
 body cap, 429     single writer; record +       write-ahead intent,  build/parse      breaker, bulkhead,
 when overloaded   alarm in one write            retry, failover,     (Stripe/CKO/      timeout, classify
                   KV index (ref:, watch:)       recovery (backoff,   Square)
                   cron sweep as a safety net    review flag)
core: Money (bigint, ISO 4217) · lifecycle (ISO 20022) · Outcome taxonomy · Payment aggregate · Mandates/policy
```

Proven properties:

- No double charge across providers (`models/PaymentLifecycle.tla`).
- A crash at any step, or any mix of network faults and crashes, never strands or repeats money movement: exhaustive crash-point test, chaos property test, `models/Recovery.tla` (liveness included). `pnpm verify:model` runs the models.
- Webhook order never matters; refunds and mandates never overspend (fast-check).
- Storage round trips, provider calls and CPU per operation, bundle size and runtime dependencies are budgeted by tests (ADR 0006).

## Where things are

| Path                                                 | What                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AGENTS.md`                                          | How to work here, and the **rule table** (every rule, and what enforces it)                                                                                                                                                                                                                                                                                                                                                    |
| `brain/`                                             | Shared memory: gotchas, learnings, plans                                                                                                                                                                                                                                                                                                                                                                                       |
| `.agents/skills/`                                    | Playbooks for recurring tasks (also exposed as `.claude/skills`)                                                                                                                                                                                                                                                                                                                                                               |
| `docs/adr/`                                          | Decisions: [canonical model](docs/adr/0001-canonical-payment-model.md) · [white-label tenancy](docs/adr/0002-white-label-multi-tenancy.md) · [key management](docs/adr/0003-key-management-and-rotation.md) · [agentic commerce](docs/adr/0004-agentic-commerce.md) · [TypeScript, agent-native repo](docs/adr/0005-typescript-and-agent-native-repo.md) · [recovery and throughput](docs/adr/0006-recovery-and-throughput.md) |
| `docs/providers/`                                    | Provider spec analysis and [comparison](docs/providers/comparison.md)                                                                                                                                                                                                                                                                                                                                                          |
| `packages/`, `apps/worker`                           | core · connector-kit · connectors · orchestrator · security · gateway · Cloudflare Worker: see `brain/plans/roadmap.md`                                                                                                                                                                                                                                                                                                        |
| `tools/eslint-plugin-payment`, `tools/lint-fixtures` | Repo-specific lint rules and the fixtures proving they fire                                                                                                                                                                                                                                                                                                                                                                    |
| `tools/scripts`, `tools/repo-checks`, `tools/load`   | Model check and bundle budget scripts · dependency allowlist test · k6 load test                                                                                                                                                                                                                                                                                                                                               |
| `models/`                                            | TLA+ models checked by TLC, each with a buggy config that must fail                                                                                                                                                                                                                                                                                                                                                            |

## License

[MIT](LICENSE)
