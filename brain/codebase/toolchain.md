# Toolchain gotchas

- **TypeScript is pinned to 6.0.x.** typescript-eslint 8.x supports `typescript <6.1` or `@typescript/native >=7.1-beta`; TS 7.0 (native) breaks type-aware lint. Revisit when typescript-eslint supports TS 7 stable.
- **`eslint.config.ts` exports a `TSESLint.FlatConfig.ConfigArray`**, not `defineConfig(...)`. With `exactOptionalPropertyTypes`, ESLint's `Plugin` type and typescript-eslint's rule types don't line up. `tseslint.config()` is deprecated.
- **Type assertions are banned repo-wide**, including in tooling. Narrow with `typeof`/`in` checks instead.
- **Lint fixtures** live in `tools/lint-fixtures/` and are ignored by `pnpm lint`. `fixtures.test.ts` lints them with `ignore: false`. Path-scoped rules (core purity, connector exceptions) also match `tools/lint-fixtures/core/**` and `tools/lint-fixtures/connectors/**`.
- Local Docker is **Colima** (`colima start`). On 2026-12-01 a stale disk lock stopped it starting; `colima stop --force` cleared it.
