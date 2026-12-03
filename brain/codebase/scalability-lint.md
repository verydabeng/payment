# Scalability guardrails: what they allow

Lint rules from ADR 0006 / AGENTS.md. What to do when one fires:

- **`payment/no-module-state`**: a constant lookup table is fine if typed read-only
  (`const X: ReadonlySet<string> = new Set([...])`). A cache goes through `memoizeByObject` (keyed by
  `env` or another per-isolate object). Tests are exempt.
- **`no-await-in-loop`**: use `Promise.all`, `inBatches(items, size, fn)` (connector-kit) when the
  fan-out must be capped, or recursion when each step really depends on the previous one (`drain` in
  `packages/gateway/src/body.ts`). Webhook signatures across rotated secrets: `anySecretMatches`.
  Tests are exempt (simulations step through time on purpose).
- **`payment/bounded-storage`** is type-aware: it matches the receiver type `KVNamespace` /
  `DurableObjectStorage` / `R2Bucket`, whatever the variable is called. A conditional argument passes
  only if both branches set `limit` / `expirationTtl`.
- **`payment/bounded-input`** (gateway only) reads the zod call chain: `z.string()` needs `.max`/`.length`,
  `z.record()` needs `.refine(maxEntries(n), …)` (zod records have no `.max`). Request bodies are read
  with `readBody()` (16 KiB cap, checked against declared length and while streaming); `req.text()`
  and friends are banned there by `no-restricted-syntax`.
- Rule-table tokens can be scoped to a file: `eslint:rule@path` checks the rule is on for that path.
