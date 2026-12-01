# Hardening plan: recoverability, then throughput

Written 2026-12-02 after auditing the code for crash recovery and high TPS. Rule: **correctness before speed**, so Batch 0 comes first. Every item names the mechanism that enforces it. A fix without an enforcer isn't done (see `add-guardrail`).

Targets until the user sets real ones: **1,000 TPS sustained**, **p99 gateway overhead < 50 ms** (excluding provider time), **no payment stuck > 24 h without escalation**. These go in ADR 0006.

## Audit: what already recovers

| Failure                                                    | Recovery today                                                                  | Proven by                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------ |
| Client retries a create/capture/refund                     | Same Idempotency-Key → same DO and same op record → same result                 | gateway + orchestrator tests   |
| Provider call times out                                    | Retry with the same provider key; never fail over; `unknown` → alarm reconciles | property test, TLA+ model      |
| Provider processed it but the response was lost            | Same-key replay returns the original result                                     | simulator e2e test             |
| Webhooks duplicated or out of order                        | Per-DO dedupe + monotonic `applySnapshot`                                       | property test                  |
| Delta webhook (Checkout capture)                           | `resyncRef` → sync the full state                                               | connector + orchestrator tests |
| Two refunds race                                           | Amount reserved before sending                                                  | orchestrator test              |
| Crash between saving the record and marking the event seen | Re-applying is a no-op (monotonic)                                              | by construction                |

## Audit: gaps (verified in code)

| #   | Gap                                                                      | Where                                                 | Consequence                                                                                                                 |
| --- | ------------------------------------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| G1  | **The alarm is set only after the RPC returns**                          | `payment-object.ts` `#after`                          | If the DO is evicted mid-call, the payment stays `created`/`capture_pending` with nothing to wake it: **stuck forever**     |
| G2  | **Capture amount is not persisted before sending**                       | `orchestrator.ts` capture `run`                       | A resumed capture may re-plan a different amount under the same provider key; Stripe answers 400, so the capture is refused |
| G3  | **Ambiguous refunds with no provider ref are never resumed**             | `reconcile` skips refunds without `providerRefundRef` | Amount stays reserved; refund stuck `pending` forever                                                                       |
| G4  | KV index is written after the DO save, and isn't atomic with it          | `DurableStore.put`                                    | Crash in between: webhooks 503 until the provider gives up (only the alarm still heals it)                                  |
| G5  | Reconciliation retries forever (backoff caps at 1 h), with no escalation | `#scheduleIfUncertain`                                | Stuck payments are invisible; nobody is told                                                                                |
| G6  | `requires_action` never times out; `authorized` never expires            | lifecycle has the states, nothing drives them         | Alarms poll every hour forever                                                                                              |
| G7  | No safety net if an alarm is lost or never set                           | no sweep                                              | Relies 100% on per-DO alarms                                                                                                |
| G8  | TLA+ model covers authorize only, with no crash action                   | `models/`                                             | Capture/refund recovery is unproven                                                                                         |

## Batch 0: recoverability (do first)

| Item                                                                                                                                                                                                                                                                                         | Fixes | Enforced by                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Write-ahead intent**: set the alarm in the same storage transaction that saves the attempt/op, _before_ any provider call                                                                                                                                                                  | G1    | crash-point test (below)                                                                                                                      |
| Persist capture/void amount in the op record before sending                                                                                                                                                                                                                                  | G2    | crash-point test                                                                                                                              |
| `reconcile` resumes every op with `done=false` using its saved provider key                                                                                                                                                                                                                  | G3    | crash-point test                                                                                                                              |
| **Outbox** in DO storage for side effects (KV index now; merchant webhooks later), drained by the alarm, idempotent                                                                                                                                                                          | G4    | test: crash between save and index → index appears after alarm                                                                                |
| Bounded reconciliation: after N tries or T hours → `needs_review` flag + alert event; payment state untouched                                                                                                                                                                                | G5    | test with a fake clock                                                                                                                        |
| Timeouts driven by alarms: `requires_action` → expire after its window; `authorized` → `expired` at the provider's auth window                                                                                                                                                               | G6    | tests with a fake clock                                                                                                                       |
| Cron sweep over the D1 read model: re-arm alarms for uncertain payments older than X                                                                                                                                                                                                         | G7    | test: delete alarm → sweep restores it                                                                                                        |
| **Crash-point testing**: a store/transport wrapper that crashes at step _k_. For every _k_ in every flow, rebuild the orchestrator on the same store, run reconcile until quiet, then assert invariants (no double charge, no lost refund, terminal or `needs_review`, reservations balance) | all   | property test over _k_ × outcomes. **This is the enforcer for "every flow is recoverable"**: a new flow without it fails `rule-table.test.ts` |
| Extend TLA+: crash/restart action; capture and refund; check liveness ("every payment eventually terminal or flagged")                                                                                                                                                                       | G8    | `pnpm verify:model` (CI)                                                                                                                      |

## Batch 1: throughput, cheap and high value

| Item                                                                                                                      | Enforced by                                 |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Remove the read-before-write in `DurableStore.put` (keep the last record in memory)                                       | I/O budget test                             |
| **I/O budget tests per endpoint**: counting store and network; e.g. authorize ≤ 2 writes, ≤ 1 read, 1 provider call       | test (fails when someone adds a round trip) |
| `Deadline` type passed from the gateway to the transport; total request budget instead of 15 s per call                   | types                                       |
| Retries in-request capped at 1 quick retry; longer retries move to alarms; jittered backoff via an injected `Random` port | types + test                                |
| Event dedupe keys and every stored key get a TTL (store API requires a retention period)                                  | types                                       |
| Cache parsed config and imported `CryptoKey`s per isolate through one sanctioned `memo` helper                            | lint (below)                                |
| Lint `no-await-in-loop` (built in), with named exceptions in the config                                                   | lint + fixture                              |
| Lint: no module-level mutable state (`let`, `new Map()` at top level) outside `memo`                                      | custom rule + fixture                       |
| Lint: every gateway zod string/array/record has `.max()`                                                                  | custom rule + fixture                       |
| Lint: storage/KV `.list()` must pass `limit`                                                                              | custom rule + fixture                       |

## Batch 2: concurrency and regression gates

| Item                                                                                                                   | Enforced by           |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Interleaving tests with `fc.scheduler()`: concurrent capture/refund/webhook on one payment, every await order          | property test         |
| Micro-benchmarks (`vitest bench`) for `applySnapshot`, connector parse, gateway handler; CI fails on > 20% regression  | CI                    |
| Worker bundle size budget (`wrangler deploy --dry-run`)                                                                | CI                    |
| Dependency allowlist for runtime packages                                                                              | test                  |
| Provider-ref index moved from KV (eventual, ~60 s) to a strongly consistent store (D1, or DO shards keyed by ref hash) | I/O budget + e2e test |

## Batch 3: proven at load (needs a deployed staging Worker)

| Item                                                                                                                       | Enforced by                        |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Nightly k6 against staging + simulator: target TPS, p99 overhead, error rate as **failing thresholds**                     | CI (nightly)                       |
| Chaos run: simulator injects timeouts/5xx/slow responses at a rate; assert zero stuck and zero double charge after the run | CI (nightly)                       |
| Per-provider concurrency limits + circuit breaker; shed load with 429 when saturated                                       | tests + k6                         |
| Sharded counters for agent/consumer velocity limits (no global hot key)                                                    | typed key builder requires a shard |
| Metrics emitted from the single transport: duration, outcome, provider; stuck-payment gauge                                | architecture                       |
