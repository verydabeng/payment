# ADR 0006 — Recoverability and throughput, enforced in code

- Status: Accepted
- Date: 2026-12-03

## Context

Two requirements: no payment may get stuck or be executed twice, whatever crashes; and the system must
sustain high TPS as the repo grows. An audit (`brain/plans/hardening.md`) found payments could get stuck
forever: the alarm was set only after the provider call returned, a capture's amount wasn't saved
before sending, ambiguous refunds were never resumed. It also found that recovery replayed requests with
no regard for how long providers honour idempotency keys, which after the window means a second charge.

Targets until real numbers replace them: **1,000 TPS sustained per deployment, p99 gateway overhead
< 50 ms excluding provider time, no payment uncertain > 24 h without a review flag.**

## Decision: recovery

1. **Intent before action (write-ahead).** Before any provider call, the record holds everything needed
   to resend the identical request (attempt id, operation key, amount, refund reservation), in ONE write.
2. **The follow-up is part of the record.** `followUp` is recomputed on every write (`recovery.ts`), and
   the Durable Object writes the alarm with the record with no await in between, so the platform commits
   them together. Work that needs a follow-up can never be durable without the alarm that performs it.
3. **Atomic read-modify-write only.** `PaymentStore` has `insert` and `update(id, fn)`, no blind `put`, so
   a copy held across a provider call can't overwrite a concurrent webhook or refund (a lost update that
   the old code allowed and the interleaving test reproduces).
4. **Recovery treats a found attempt as ambiguous.** An attempt or operation found by recovery may have
   executed before the crash: it is marked `unknown` before replay, and a "not executed" answer to a
   resumed call proves nothing. No failover, no refusal, after that.
5. **Never resend past the idempotency window** (`ProviderCapabilities.idempotencyWindowMs`). Past it, the
   payment is flagged for review instead: a person, or a provider search, must decide.
6. **Bounded self-healing.** Backoff with jitter (30 s doubling to 1 h); after 12 unresolved wake-ups the
   payment is flagged (`review`) and the observer alerts, and retrying continues. Authorized payments wake
   once, at their authorization window, instead of polling.
7. **Level-triggered side effects.** The KV index (`ref:` for webhook routing, `watch:` for payments with
   pending recovery) is derived from the record and converged after each call; while it's behind, the
   alarm stays armed to retry it. A cron sweep pokes `watch:` payments as a net under platform alarm loss.
8. **Single flight.** Concurrent duplicates of one operation (or recovery racing a request) join the call
   in flight instead of sending the same key twice (providers answer 409).

## Decision: throughput

- A request has one **deadline** (`Limits.budgetMs`); every provider call gets the remaining time, and a
  call that can't start in time is deferred to the alarm (the intent is already durable). `runFlow` has no
  default timeout, so no call can be made without one.
- **At most one quick retry in a request** (`RetryPolicy.maxAttempts: 1 | 2`, a type). Longer retry chains
  belong to the alarm, never to a request holding a connection and a Durable Object.
- **Bounded storage per payment**: webhook dedupe ids live in the record, capped at 64 (older duplicates
  are harmless: snapshots are monotonic); KV entries carry TTLs.
- **Per-isolate caching only through `memoizeByObject`** (config, gateway, imported HMAC keys).
- **The provider-ref index stays on KV** (read on every webhook, global, cheap) despite eventual
  consistency (~60 s). A webhook that beats propagation finds no payment and gets `503 retry_later`;
  providers retry on a scale of minutes, and the payment's own alarm reconciles without the webhook
  anyway, so a late or lost webhook costs latency, never correctness. The Durable Object re-checks the
  ref against its own record (no trust in the index). Revisit only if webhook-driven latency matters
  (e.g. 3DS completion UX): then route by a ref → id map in a Durable Object.
- **Fail fast under overload.** Provider calls pass a per-host circuit breaker (5 consecutive failures
  open it for 30 s, then one probe) and a concurrency cap (`PROVIDER_MAX_IN_FLIGHT`, default 64). A
  refused call answers `not_sent`, which is true, so it fails over or is left to the alarm. The
  gateway admits at most 512 requests per isolate and answers 429 + `Retry-After` beyond that. Both
  are per isolate (no shared state to coordinate); one `provider call` log line per call is the
  latency and error-rate metric.
- **Not built: sharded counters.** Nothing counts globally yet; when something must (per-tenant
  spend, rate limits), shard the key rather than funnel every request through one Durable Object.
- **No unbounded work per request**: mutable module state, unpaged listings, non-expiring KV writes,
  unbounded input schemas, unbounded body reads and serial awaits in loops are all lint errors.
- **Budgets that fail the build**: storage round trips and provider calls per operation (exact), CPU
  per payment flow (~30x headroom over the measured median, to stay CI-noise proof), Worker bundle
  size (gzip), and an allowlist of runtime dependencies with internal layering.

## Enforcement

| Guarantee                                                         | Enforced by                                                                                                              |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Every state-changing flow survives a crash at any step            | `packages/orchestrator/test/crash.test.ts` (exhaustive over k)                                                           |
| A new state-changing method can't skip crash coverage             | same test: public methods must be listed in a scenario                                                                   |
| No lost update under any interleaving                             | `recovery.test.ts` (fast-check scheduler) + no `put` in port                                                             |
| Storage round trips and provider calls per operation don't grow   | `packages/orchestrator/test/io-budget.test.ts`                                                                           |
| One deadline, one quick retry                                     | types (`runFlow` timeout required, `maxAttempts: 1 \| 2`)                                                                |
| Crash/restart, capture, refund, liveness                          | `models/Recovery.tla` (TLC in CI)                                                                                        |
| No unbounded work per request (state, storage, input, loops)      | lint: `payment/no-module-state`, `payment/bounded-storage`, `payment/bounded-input`, `no-await-in-loop`, `readBody` only |
| Any mix of network faults and crashes converges to provider truth | `chaos.test.ts` (fast-check, faults during recovery too; pinned counterexamples)                                         |
| Breaker, bulkhead and load shedding                               | `guarded-transport.test.ts`, `runtime.test.ts`, `gateway.test.ts`                                                        |
| Load targets (1,000 TPS, p99 < 50 ms)                             | `tools/load/payments.k6.js` thresholds; `load` workflow (manual until staging exists)                                    |
| CPU, bundle size and dependencies don't grow by accident          | `cpu-budget.test.ts`, `tools/scripts/check-bundle.sh`, `tools/repo-checks/test/dependencies.test.ts`                     |

The crash test was checked against three re-introduced bugs (no resume of operations; no ambiguity on
recovered attempts; "not executed" on a resumed send trusted) and fails on each.

## Consequences

- A payment whose request ran out of budget answers `created`/`processing`; clients poll or wait for the
  webhook. Recovery after a deferral is conservative (no failover).
- Idempotency windows: Stripe documents ≥ 24 h; Checkout.com 72 h (2xx responses only); Square doesn't
  document one. All three are set to 24 h: shorter than real only costs an earlier review flag, longer
  would cost a double execution. ⚠️ Verify Square's in sandbox.
- Stripe partial capture releases the rest of the authorisation, so the payment is `captured`, matching
  the provider's own numbers.
