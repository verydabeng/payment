# Fault tests: make them able to fail

Lessons from building `crash.test.ts` and `chaos.test.ts` (ADR 0006). Both passed on their first run
and caught nothing until fixed; each was then checked by re-introducing a known bug.

- **Mutation-check every new fault test.** Re-introduce a bug it should catch (e.g. drop the
  `resumed && retryable → ambiguous` rule in `#commit`), see it fail, restore. Restore from git, not
  from a temp copy made inside a loop (that once copied the mutant over the backup).
- **Fault the recovery path, not just the first attempt.** The dangerous case is a failure on the send
  that RESUMES lost work: a refusal then looks like "never executed". A chaos run whose network heals
  before recovery can't see it.
- **Include our own crash.** A lost response marks the payment `unknown`, which protects it; a crash
  loses even that mark. Faults without crashes miss the worst interleavings.
- **Quick retry hides single refusals.** One refused try is retried; it takes two in a row to reach
  the commit logic (`maxAttempts: 2`).
- **Pin what random search finds rarely.** `chaos.test.ts` keeps `REGRESSIONS` (fast-check `examples`):
  random search alone found the resumed-refusal bug in 2 of 3 seeds at 1,000 runs.
