---
name: add-guardrail
description: Turn a repeated mistake or a prose rule into an enforced guardrail (lint rule, type, or test) with a fixture proving it fires and a row in the AGENTS.md rule table. Use when the same correction happens twice or a rule has no enforcer.
---

# Add a guardrail

Fix the mistake class at the **highest level that works**:

1. **Architecture**: one owner per piece of state, one supported way per task. Make the wrong import impossible (package `exports`, ports).
2. **Types**: make the bad state unrepresentable (branded types, discriminated unions, required parameters).
3. **Lint**: if bad code still compiles, add a rule whose message names what to use instead.
4. **Test**: assert the observable behaviour.
5. **Prose** (AGENTS.md judgment rules): last resort, for real judgment calls only.

## Steps (lint rule)

1. **Write the failing fixture first**: `tools/lint-fixtures/<name>.ts` with `// expect-lint: <rule-id>` and the smallest code that breaks the rule. Use `core/`, `connectors/` or `gateway/` subfolders for path-scoped rules.
2. Run `pnpm test`. The fixture test must fail (rule not firing yet).
3. Enable a built-in rule in `eslint.config.ts`, or add a custom rule under `tools/eslint-plugin-payment/src/rules/` and register it in `src/index.ts`. The message must say what to do instead.
4. Run `pnpm test`. The fixture now passes.
5. Add a row to the AGENTS.md **Rule table**: `Rule | Why | Enforced by` with `eslint:<rule-id>` (or `eslint:<rule-id>@<file>` for a rule scoped to some paths: the test checks it is on for that file). `rule-table.test.ts` checks the row.
6. Prove it on real code too: break a real call site, see the rule fire, revert. A fixture shaped unlike the real code can pass while the rule misses production (type-aware rules especially).
7. Run `pnpm lint`. If existing code violates the rule, fix it in the same change, or (only if the pattern is widespread) scope the rule to new code and record that in the brain.
8. Run `pnpm verify` and commit: `chore(guardrail): Enforce <rule>`.

## Evidence to report

The fixture path, the test output before (failing) and after (passing), and the rule-table row.
