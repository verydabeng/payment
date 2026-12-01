# Snapshot ordering: reachability, not single edges

Found by the property test in `packages/core/test/payment.test.ts` (2026-12-01, measured).

A webhook or poll can report a state several steps ahead of ours, e.g. we hold `created` (the auth response was lost) and the first event says `partially_captured`. Requiring a direct `LIFECYCLE` edge dropped that event, so the payment got stuck.

The rule now:

- **Commands** (our own calls) must follow a direct edge: `canTransition`.
- **Snapshots** may jump to any state **reachable** from the current one, provided rank never decreases: `acceptsSnapshot`.

Rollback edges (`capture_pending → authorized` on a declined capture) remain command-only, because they lower the rank.
