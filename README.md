# payment

A white-label **payment orchestration skeleton**: one canonical, ISO-aligned payment API in front of many providers (starting with Stripe, Checkout.com and Square), with controls for consumer shopping agents. It runs on Cloudflare Workers.

The repo is built to be extended by many people and AI agents at once. Correctness is enforced mechanically (strict types, custom lint rules proven by fixtures, a rule table, one `verify` gate), so changes from internal users working with AI are safe by construction. Inspired by [pstack / poteto-mode](https://github.com/cursor/plugins/tree/main/pstack), [noodle](https://github.com/poteto/noodle) and, for payment architecture, [Hyperswitch](https://github.com/juspay/hyperswitch).

## Quick start

```bash
pnpm install       # also installs git hooks (.githooks)
pnpm verify        # format + typecheck + lint + tests: the one gate
```

## Where things are

| Path                                                 | What                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md`                                          | How to work here, and the **rule table** (every rule, and what enforces it)                                                                                                                                                                                         |
| `brain/`                                             | Shared memory: gotchas, learnings, plans                                                                                                                                                                                                                            |
| `.agents/skills/`                                    | Playbooks for recurring tasks (also exposed as `.claude/skills`)                                                                                                                                                                                                    |
| `docs/adr/`                                          | Decisions: [canonical model](docs/adr/0001-canonical-payment-model.md) · [white-label tenancy](docs/adr/0002-white-label-multi-tenancy.md) · [key management](docs/adr/0003-key-management-and-rotation.md) · [agentic commerce](docs/adr/0004-agentic-commerce.md) |
| `docs/providers/`                                    | Provider spec analysis and [comparison](docs/providers/comparison.md)                                                                                                                                                                                               |
| `packages/`                                          | Code (core, connector-kit, connectors, gateway): see `brain/plans/roadmap.md`                                                                                                                                                                                       |
| `tools/eslint-plugin-payment`, `tools/lint-fixtures` | Repo-specific lint rules and the fixtures proving they fire                                                                                                                                                                                                         |
