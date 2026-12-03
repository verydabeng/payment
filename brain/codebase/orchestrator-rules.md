# Orchestrator: non-obvious rules

Code: `packages/orchestrator/src/orchestrator.ts` and `recovery.ts`. Proven by `packages/orchestrator/test/*.test.ts` (crash, I/O budget, interleavings) and `models/PaymentLifecycle.tla` + `models/Recovery.tla`. Decisions: ADR 0006.

- **An ambiguous try taints the whole call.** If try 1 times out and try 2 (same key) gets connection-refused, the result is still `ambiguous`, because try 1 may have charged. `#call` enforces this, and a property test checks it ("after any ambiguous answer, no other provider is ever called").
- **No failover out of `unknown`**, even on reconciliation. `unpinProvider` only works from `created`.
- **Persist before send, alarm included.** The pin, attempt id, op amount and refund reservation are stored before the HTTP call, in the same write as `followUp` (and so the Durable Object alarm). A crash mid-call leaves a record the alarm replays with the same key.
- **Every write goes through `#change`** (`store.update(id, fn)`), never a copy written back: a copy held across a provider call would overwrite a concurrent webhook or refund. There is no `put` on `PaymentStore`.
- **Recovered work is ambiguous.** A found attempt is marked `unknown` before replay, and a retryable/"not sent" answer to a resumed call proves nothing. The crash test only caught the missing `unknown` once the transport also _refused_ after restart; keep `refuseAfterCrash` in it.
- **Never resend past `idempotencyWindowMs`**: flag for review instead (the provider would execute it again).
- **Failover needs a token per provider.** Tokens are provider-scoped (`pm_…`, `cnon:…`, `tok_…`). A client that tokenized only for Stripe can't fail over. Network tokens or a vault would remove this limit (out of scope; PCI).
- **Refunds reserve before sending.** A pending refund counts against `refundable`, so two concurrent refunds can't exceed the captured amount.
- **No per-request state on the Orchestrator instance.** A Durable Object interleaves requests at every `await`. (An early draft kept the current op key on `this`, which was a real race.)
- ⚠️ **Stripe caches 500s for an idempotency key.** Replaying an ambiguous Stripe create can return the same 500 forever. Reconciliation then needs a metadata search (`metadata[attempt_id]`). Not built yet; such payments stay `unknown` and are flagged for review after 12 wake-ups (ADR 0006).
