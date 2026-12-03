# Hardening: recoverability, then throughput

Audit written 2026-12-02; Batches 0–3 built 2026-12-03 (commits `afa3149`..`de99643`). Decisions and
targets live in ADR 0006; enforcers in the AGENTS.md rule table. This note keeps the audit trail and
what is still open.

## Gaps found, and how each closed

| #   | Gap (verified in code, 2026-12-02)                                                        | Closed by                                                                                                  |
| --- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| G1  | Alarm set only after the RPC returned: an evicted DO left a stuck payment                 | `followUp` written with the record, alarm in the same write (`DurableStore.#write`)                        |
| G2  | Capture amount not persisted before sending                                               | `OperationRecord` carries amount / refund id, written in the same `#change` as the intent                  |
| G3  | Ambiguous refunds without a provider ref never resumed                                    | `#sync` resumes every op with `done=false` under its saved key                                             |
| G4  | KV index written after the save, not atomic with it                                       | level-triggered projection: `published` state in DO storage, alarm kept armed until KV matches (no outbox) |
| G5  | Reconciliation retried forever, silently                                                  | backoff with jitter; `review` flag + `Observer.reviewNeeded` after 12 wake-ups                             |
| G6  | `requires_action` / `authorized` never time out                                           | `authorized`: `auth_expiry` follow-up at the provider's authorization window. `requires_action`: see Open  |
| G7  | No safety net under lost alarms                                                           | `watch:` keys in KV + `*/5` cron sweep calling `heal()` (KV list, not the D1 read model first planned)     |
| G8  | TLA+ covered authorize only, no crash                                                     | `models/Recovery.tla`: crash, capture/refund, idempotency window, liveness; two buggy configs must fail    |
| G9  | Found while building: recovery would resend after the provider forgot the idempotency key | `ProviderCapabilities.idempotencyWindowMs`; past it, flag for review instead of resending                  |

Also found while building: a copy of the record held across a provider call could overwrite a
concurrent webhook or refund (lost update). Fixed by removing `put` from `PaymentStore` (only
`update(id, fn)`), proven by the fast-check scheduler test.

## Planned vs built (where they differ)

- **Read-before-write in the store** stays: atomicity (`update(id, fn)`) matters more than one cached read.
- **Event-dedupe TTLs** became a cap: 64 ids kept in the record (`SEEN_EVENTS_KEPT`); snapshots are monotonic.
- **Micro-benchmarks with a 20% gate** became a CPU budget test with ~30x headroom: percentage gates on
  shared CI runners fail on noise.
- **Provider-ref index off KV**: decided against (ADR 0006). A webhook that beats propagation gets 503 and
  the provider retries; the alarm reconciles anyway.
- **Nightly k6** is manual (`load` workflow) until a staging deployment exists.
- **Sharded counters**: not built; nothing counts globally yet.
- **Metrics**: `provider call` (per call), `payment wake` (per recovery step), `payment needs review`,
  `load shed` and `sweep` log lines. No dashboard yet.

## Open

- `requires_action` is polled and flagged for review after 12 tries, but never moved to `expired`. Needs
  each provider's 3DS session lifetime (spec docs) and an `action_expiry` follow-up.
- Run `tools/load/payments.k6.js` against `wrangler dev` or staging and record real numbers in ADR 0006.
  (k6 parses and validates the script; it has not been run against a server.)
- Turn the `provider call` / `payment wake` log lines into dashboards and an alert on `review`.
- Square's idempotency window is undocumented and assumed 24 h: verify in sandbox (Checkout.com documents 72 h; we use 24 h on purpose).
