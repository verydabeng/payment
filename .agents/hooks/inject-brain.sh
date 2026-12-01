#!/bin/sh
# SessionStart hook: give every agent session the shared brain index and the commands.
set -eu
root="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel)}"
echo "## brain/index.md (shared memory; read relevant notes before acting)"
cat "$root/brain/index.md"
echo
echo "Check command: pnpm verify. Rule table and playbooks: AGENTS.md, .agents/skills/."
