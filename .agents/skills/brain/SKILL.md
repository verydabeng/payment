---
name: brain
description: Read and write the repo's shared memory in brain/. Use at the start of a task to load relevant notes, and after a correction, surprise, or non-obvious finding to record it.
---

# Brain

`brain/` is shared memory across sessions and people. Design decisions belong in `docs/adr/`; the brain holds working knowledge such as gotchas, learnings and plans.

**Read**: open `brain/index.md`, then only the notes relevant to the task.

**Write** when:

- someone corrected you, so the next agent doesn't repeat it;
- something surprised you (a tool quirk, a provider behaviour that differs from its docs);
- you learned a codebase fact that isn't obvious from the code.

**Rules**

- One topic per file, under `brain/codebase/`, `brain/providers/` or `brain/plans/`. Add a `[[path]]` link with a one-line hook to `brain/index.md`.
- State facts with dates and evidence ("measured", "from docs", "guess").
- Update or delete notes that are no longer true. A stale note is worse than none.
- If a lesson can be enforced (lint, type, test), do that instead and note it in the AGENTS.md rule table (skill: `add-guardrail`). The note then becomes unnecessary.
