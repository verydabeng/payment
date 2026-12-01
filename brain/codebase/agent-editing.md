# Editing gotchas for agents

- **`pnpm format` reflows code.** A scripted `str.replace` / `sed` written against the pre-format text then silently does nothing. Use the Edit tool, or assert that each replacement matched (`assert old in s`). This bit us twice on 2026-12-02.
- **No inline `eslint-disable`** (`linterOptions.noInlineConfig`). A directive is ignored and itself fails lint. Real exceptions go in `eslint.config.ts` as a `files:` override with a comment saying why. See the boundary modules: `transport.ts` (fetch), `parse.ts` (JSON.parse), `logger.ts` (console).
- **Test helpers** under `packages/*/test/` get the relaxed test rules even when they aren't `*.test.ts`.
