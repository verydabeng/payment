# Orchestrator: non-obvious rules

Code: `packages/orchestrator/src/orchestrator.ts`. Proven by `packages/orchestrator/test/orchestrator.test.ts` and `models/PaymentLifecycle.tla`.

- **An ambiguous try taints the whole call.** If try 1 times out and try 2 (same key) gets connection-refused, the result is still `ambiguous`, because try 1 may have charged. `#call` enforces this, and a property test checks it ("after any ambiguous answer, no other provider is ever called").
- **No failover out of `unknown`**, even on reconciliation. `unpinProvider` only works from `created`.
- **Persist before send.** The pin and attempt id are stored before the HTTP call, so a crash mid-call leaves a record that reconciliation can replay with the same key.
- **Failover needs a token per provider.** Tokens are provider-scoped (`pm_…`, `cnon:…`, `tok_…`). A client that tokenized only for Stripe can't fail over. Network tokens or a vault would remove this limit (out of scope; PCI).
- **Refunds reserve before sending.** A pending refund counts against `refundable`, so two concurrent refunds can't exceed the captured amount.
- **No per-request state on the Orchestrator instance.** A Durable Object interleaves requests at every `await`. (An early draft kept the current op key on `this`, which was a real race.)
- ⚠️ **Stripe caches 500s for an idempotency key.** Replaying an ambiguous Stripe create can return the same 500 forever. Reconciliation then needs a metadata search (`metadata[attempt_id]`). Not built yet; such payments stay `unknown` for manual review.
