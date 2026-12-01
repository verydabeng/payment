# Lint fixtures

Each `.ts` file here is a deliberate violation (or a deliberate non-violation). Its `// expect-lint:` header lists exactly the rule ids ESLint must report. `tools/eslint-plugin-payment/test/fixtures.test.ts` lints these files with the real `eslint.config.ts` and fails if the reported set differs.

This proves every guardrail in the AGENTS.md rule table actually fires. To add a rule, add a fixture that breaks it first.

`core/` and `connectors/` are matched by the same path-scoped config blocks as `packages/core/src` and `packages/connectors/src`.
