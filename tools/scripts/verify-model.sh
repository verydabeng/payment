#!/bin/sh
# Model-check models/*.tla with TLC. The correct config must pass; the buggy config must FAIL
# (proving the model detects the double charge it guards against). Needs Java 17+.
set -eu
root="$(cd "$(dirname "$0")/../.." && pwd)"
version="v1.7.4"
sha="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/payment-tla"
jar="$cache/tla2tools-$version.jar"
mkdir -p "$cache"
if [ ! -f "$jar" ]; then
  curl -fsSL -o "$jar.tmp" "https://github.com/tlaplus/tlaplus/releases/download/$version/tla2tools.jar"
  echo "$sha  $jar.tmp" | shasum -a 256 -c - >/dev/null || { echo "tla2tools checksum mismatch" >&2; rm -f "$jar.tmp"; exit 1; }
  mv "$jar.tmp" "$jar"
fi
java="${JAVA_HOME:+$JAVA_HOME/bin/}java"
meta="$(mktemp -d)"
trap 'rm -rf "$meta"' EXIT
cd "$root/models"
echo "== PaymentLifecycle (must pass)"
"$java" -cp "$jar" tlc2.TLC -workers auto -metadir "$meta/ok" -config PaymentLifecycle.cfg PaymentLifecycle.tla > "$meta/ok.log" 2>&1 || { cat "$meta/ok.log"; exit 1; }
grep -E "distinct states|No error" "$meta/ok.log"
echo "== PaymentLifecycleBuggy (must find a double charge)"
if "$java" -cp "$jar" tlc2.TLC -workers auto -metadir "$meta/bug" -config PaymentLifecycleBuggy.cfg PaymentLifecycle.tla > "$meta/bug.log" 2>&1; then
  echo "expected TLC to find NoDoubleCharge violated in the buggy config, but it passed" >&2; exit 1
fi
grep -q "Invariant NoDoubleCharge is violated" "$meta/bug.log" || { cat "$meta/bug.log"; exit 1; }
echo "found NoDoubleCharge violation as expected"
