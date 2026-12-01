# Formal models

`PaymentLifecycle.tla` models one payment, the orchestrator and several providers over an unreliable network:

- requests time out before or after the provider processes them;
- timed-out requests may still arrive later;
- webhooks arrive in any order and are duplicated.

TLC checks every interleaving for these properties:

| Property                | Meaning                                                                |
| ----------------------- | ---------------------------------------------------------------------- |
| `NoDoubleCharge`        | never charged by two providers                                         |
| `ChargeOnlyOnPinned`    | any charge is at the provider we pinned, so reconciliation can find it |
| `CapturedIsReal`        | we never report captured unless the provider captured                  |
| `FailedMeansNotCharged` | "failed" only when nothing was charged anywhere                        |
| `Monotonic`             | status never moves backwards                                           |

`PaymentLifecycleBuggy.cfg` flips `FailoverOnAmbiguous` (the classic bug: "it timed out, try another provider"). The run **must** find a `NoDoubleCharge` counterexample. That proves the model can detect what it guards against, the same idea as `tools/lint-fixtures`.

Run with `pnpm verify:model` (needs Java 17+; downloads a pinned, checksum-verified `tla2tools.jar`). It runs in CI as the `model` job. Keep the model in step with `packages/core/src/status.ts` and the orchestrator's failover rule.
