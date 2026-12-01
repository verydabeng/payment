# ADR 0005: TypeScript, and a repo that enforces its own rules

- Status: Accepted
- Date: 2026-12-01
- Supersedes the Kotlin/Spring stack choice in the original plan

## Context

The repo will be extended mostly by AI agents, driven by engineers and by internal business users, and by many people concurrently. In that setting the language matters less than **how much correctness the repo can enforce mechanically, and how fast its feedback loop is**. We also host on Cloudflare.

## Decision

- **Strict TypeScript** (6.0; see `brain/codebase/toolchain.md`) on **Cloudflare Workers**. It has the fastest check loop, it's native to Workers (Durable Objects, Queues, Workflows) and to the MCP/agent ecosystem, and its weak spots are closed by configuration:
  - `strict`, `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`
  - type-aware ESLint (`strictTypeChecked`)
  - type assertions banned
  - exhaustive switches over unions with no `default`
  - custom payment lint rules
- **Guardrails are a product feature.** Following pstack's `/correct`, a mistake is fixed at the highest level that works: architecture, then types, then lint, then tests, and prose last. Every rule sits in the AGENTS.md rule table with its enforcer. A test fails if an enforcer is missing, and every lint rule has a fixture proving it fires.
- **Built for many contributors** (from noodle): one `pnpm verify` gate shared by the pre-commit hook and CI, Conventional Commits enforced by a hook, a worktree per session, shared memory in `brain/` injected at session start, vendor-neutral skills in `.agents/skills/`, and CODEOWNERS on correctness-critical areas.
- **From Hyperswitch**, a reference rather than a dependency:
  - Copy its per-flow connector shape (authorize, sync, capture, void, refund, refund-sync, each as request builder, response transformer and error mapper) and its masking of secrets.
  - **Avoid** its `add_connector.sh`, which `sed`-edits about 15 hand-maintained lists. Here a connector is one folder plus one registry entry, and a test fails if they disagree.

## Consequences

- Rust was the runner-up (stronger compiler, slower loop, more friction on Workers). Kotlin lost on loop speed and Workers fit.
- The ADRs and provider analysis don't depend on the language and carry over unchanged.
