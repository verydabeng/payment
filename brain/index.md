# Brain index

Shared, persistent memory for everyone (human or agent) working in this repo. Read the notes relevant to your task before acting. Write a note after a correction, a surprise, or a non-obvious codebase fact. One topic per file; link it here. Delete notes that stop being true.

Design decisions live in `docs/adr/`, not here. The brain holds working knowledge.

## Codebase

- [[codebase/toolchain]]: why TypeScript 6.0 (not 7.0), ESLint config typing, Docker/Colima notes
- [[codebase/agent-editing]]: format reflows break scripted edits; no inline eslint-disable
- [[codebase/orchestrator-rules]]: ambiguity taints retries, write-ahead intent + alarm, atomic `#change`, idempotency window
- [[codebase/fault-testing]]: crash/chaos tests must fault recovery too; mutation-check them; pin counterexamples
- [[codebase/scalability-lint]]: what the scalability lint rules allow and the sanctioned fixes
- [[codebase/webhook-deltas]]: delta webhooks (Checkout.com captures) must trigger a re-sync, never a merge
- [[codebase/snapshot-ordering]]: webhooks may skip states (reachability) but never go backwards

## Plans

- [[plans/roadmap]]: current milestone order
- [[plans/backlog]]: missing features by area and tier (Now / Next / Later)
- [[plans/showcase]]: public keyless demo on Cloudflare (simulated providers); the current track
- [[plans/hardening]]: recoverability gaps (verified) + throughput plan, each with its enforcer; do Batch 0 first
