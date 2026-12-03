# AGENTS.md

A white-label **payment orchestration skeleton**: one canonical, ISO-aligned payment API in front of many providers (Stripe, Checkout.com, Square to start), with agentic-commerce controls. It's built so that many people and many AI agents can extend it safely. Correctness is enforced by the repo, not by reviewers.

Assume you see only the files you open, will copy the nearest example, and will take the shortest path that compiles. The repo is designed so that a change that looks right in one file is right for the whole repo. When it isn't, fix the repo (see "Rule table").

## Start here

1. Read `brain/index.md` (shared memory: learnings, gotchas, active plans). The SessionStart hook injects it.
2. Design docs: `docs/adr/` (decisions) and `docs/providers/` (provider spec analysis + canonical model).
3. Find a playbook in `.agents/skills/` that matches your task, and follow it.

## Commands

| Command        | What                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------- |
| `pnpm install` | install; also points git at `.githooks/`                                                      |
| `pnpm verify`  | **the** check: format, typecheck, lint, tests. Same locally, in the pre-commit hook and in CI |
| `pnpm format`  | auto-format                                                                                   |

Done means `pnpm verify` passes **and** you proved the behaviour on the real thing (run it, read the value). "It compiles" is not done.

## Working alongside others

- **One worktree per session.** Many agents and humans work concurrently. Never edit a checkout another session may be using: `git worktree add ../payment-<topic> -b <topic>`.
- **Small verified units.** Each commit builds, passes `pnpm verify`, and does one thing.
- **Commits:** `type(scope): Subject` (Conventional Commits, subject ≤ 70 chars, capitalised, no trailing period). Enforced by `.githooks/commit-msg`.
- **Protected areas** (`CODEOWNERS`): `packages/core`, `packages/security`, `eslint.config.ts`, `tools/eslint-plugin-payment`, this file. Changes there need a human owner's review.
- **Write to the brain** after a correction, a surprise, or a non-obvious codebase fact: one topic per file under `brain/`, linked from `brain/index.md`.

## Rule table

Every rule pairs with what enforces it. `tools/eslint-plugin-payment/test/rule-table.test.ts` checks that each enforcer exists and is switched on, and each lint rule has a fixture in `tools/lint-fixtures/` proving it fires. A rule with no enforcer is a bug in the repo: add the enforcer (playbook: `.agents/skills/add-guardrail`).

| Rule                                                                                                                                      | Why                                                                                              | Enforced by                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Money is never a JS `number`; use `Money` / `MinorUnits`                                                                                  | float rounding, > 2^53                                                                           | `eslint:payment/no-number-money`                                                                                                                             |
| Never branch on a provider id outside its connector; declare a capability                                                                 | adding provider #4 must not touch core (ADR 0001)                                                | `eslint:payment/no-provider-branching`                                                                                                                       |
| Handle every union variant explicitly; no `default` over a union                                                                          | a new `Outcome` variant must break the build where it isn't handled                              | `eslint:@typescript-eslint/switch-exhaustiveness-check`                                                                                                      |
| No type assertions; parse external data with a schema at the boundary                                                                     | casts hide malformed provider/agent input                                                        | `eslint:@typescript-eslint/consistent-type-assertions`, `eslint:no-restricted-properties`                                                                    |
| Network IO only through `HttpTransport`                                                                                                   | every call timed, classified (`Outcome`), redacted                                               | `eslint:no-restricted-globals`                                                                                                                               |
| No `console`; use the redacting logger                                                                                                    | secrets must never reach logs (ADR 0003)                                                         | `eslint:no-console`                                                                                                                                          |
| `@payment/core` is pure: no clock, randomness or IO                                                                                       | deterministic, property-testable domain                                                          | `eslint:no-restricted-syntax`                                                                                                                                |
| No inline `eslint-disable`; exceptions are scoped in `eslint.config.ts`                                                                   | a silenced rule protects nothing; exceptions must be reviewed                                    | `test:tools/lint-fixtures/inline-disable.ts` (linterOptions.noInlineConfig)                                                                                  |
| Imports come before any other statement                                                                                                   | a dependency hidden below code is missed by readers and agents                                   | `eslint:payment/imports-first`                                                                                                                               |
| Every lint guardrail is proven to fire                                                                                                    | a rule that never fires protects nothing                                                         | `test:tools/eslint-plugin-payment/test/fixtures.test.ts`                                                                                                     |
| Every rule in this table has a live enforcer                                                                                              | prose rules rot                                                                                  | `test:tools/eslint-plugin-payment/test/rule-table.test.ts`                                                                                                   |
| Never fail over after an ambiguous outcome; never double charge; status never moves backwards                                             | the costliest payment bug; proven for all interleavings                                          | `test:packages/core/test/payment.test.ts`, `ci:tools/scripts/verify-model.sh` (TLA+ model in `models/`)                                                      |
| Every state-changing flow survives a crash at any step, and any mix of network faults and crashes (resumable intent, no double execution) | a crash or flaky provider mid-payment must never strand or repeat money movement                 | `test:packages/orchestrator/test/crash.test.ts`, `test:packages/orchestrator/test/chaos.test.ts`, `ci:tools/scripts/verify-model.sh` (`models/Recovery.tla`) |
| Provider calls pass a circuit breaker and per-provider concurrency cap; the gateway sheds load (429) past its in-flight cap               | one sick or slow provider must not take every connection; overload must fail fast, not queue     | `test:packages/connector-kit/test/guarded-transport.test.ts`, `test:apps/worker/test/runtime.test.ts`, `test:packages/gateway/test/gateway.test.ts`          |
| Payment writes are atomic read-modify-write; the follow-up alarm is in the same write                                                     | a stale copy must not overwrite a webhook or refund (ADR 0006)                                   | `test:packages/orchestrator/test/recovery.test.ts`                                                                                                           |
| Each operation stays within its storage, provider-call and CPU budget; the Worker bundle within its size budget                           | throughput is round trips and CPU; cold starts parse the bundle; any increase must be deliberate | `test:packages/orchestrator/test/io-budget.test.ts`, `test:packages/orchestrator/test/cpu-budget.test.ts`, `ci:tools/scripts/check-bundle.sh`                |
| Runtime dependencies are allowlisted with a reason; packages depend only on lower layers                                                  | each dependency is bundle weight, supply-chain risk and unaudited IO; core stays pure            | `test:tools/repo-checks/test/dependencies.test.ts`                                                                                                           |
| No mutable state at module scope; per-isolate caches only via `memoizeByObject`                                                           | an isolate serves many requests and tenants; module state leaks between them and grows unbounded | `eslint:payment/no-module-state`                                                                                                                             |
| No `await` inside a loop; batch with `Promise.all` / `inBatches`                                                                          | N serial round trips multiply latency under load                                                 | `eslint:no-await-in-loop`                                                                                                                                    |
| Storage listings pass `limit`; KV writes carry `expirationTtl`                                                                            | storage and scan cost must stay bounded as traffic grows                                         | `eslint:payment/bounded-storage`                                                                                                                             |
| Untrusted-input schemas bound every string, array and record; bodies are read only via `readBody` (size-capped)                           | an attacker must not be able to force unbounded work per request                                 | `eslint:payment/bounded-input@packages/gateway/src/http.ts`, `eslint:no-restricted-syntax@packages/gateway/src/http.ts`                                      |
| Conventional commit messages                                                                                                              | readable history for humans and agents                                                           | `hook:.githooks/commit-msg`                                                                                                                                  |

### Judgment rules (no mechanical enforcer yet)

Before adding one here, try to encode it in a lint rule, a type, or a test.

- Error messages describe the failure state ("payment not found"), not an expectation ("payment must exist").
- No backward-compatibility shims unless explicitly requested. Migrate callers, then delete the old path.
- Prefer the smallest change that solves the problem. Delete before you add.
