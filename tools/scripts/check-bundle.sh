#!/bin/sh
# Worker bundle budget. The bundle is parsed on every cold start, in every isolate, so its size is
# latency at high TPS. Fails when the gzipped bundle exceeds the budget; raise it only deliberately
# (ADR 0006), with the reason in the commit. Measured 149 KiB gzip on 2026-12-03 (mostly zod).
set -eu
budget_kib=192
root="$(cd "$(dirname "$0")/../.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
cd "$root/apps/worker"
pnpm exec wrangler deploy --dry-run --outdir "$out" > "$out/wrangler.log" 2>&1 || { cat "$out/wrangler.log"; exit 1; }
bytes=$(gzip -c "$out/worker.js" | wc -c | tr -d ' ')
kib=$((bytes / 1024))
if [ "$kib" -gt "$budget_kib" ]; then
  echo "worker bundle is ${kib} KiB gzipped, over the ${budget_kib} KiB budget" >&2
  exit 1
fi
echo "worker bundle ${kib} KiB gzipped (budget ${budget_kib} KiB)"
