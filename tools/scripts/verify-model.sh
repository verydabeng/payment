#!/bin/sh
# Model-check models/*.tla with TLC. Each correct config must pass; each buggy config must FAIL with
# the expected violation (proving the model detects the bug it guards against). Needs Java 17+
# (set JAVA_HOME if `java` is not on PATH).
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

# tlc <module> <config> [extra TLC flags]: log in $meta/<config>.log; returns TLC's exit status.
tlc() {
  module="$1"; config="$2"; shift 2
  "$java" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -metadir "$meta/$config" "$@" \
    -config "$config.cfg" "$module.tla" > "$meta/$config.log" 2>&1
}

must_pass() {
  echo "== $2 (must pass)"
  module="$1"; config="$2"; shift 2
  tlc "$module" "$config" "$@" || { cat "$meta/$config.log"; exit 1; }
  grep -E "distinct states found, 0 states left|No error" "$meta/$config.log" | tail -2
}

must_fail() {
  echo "== $2 (must find: $3)"
  module="$1"; config="$2"; expected="$3"; shift 3
  if tlc "$module" "$config" "$@"; then
    echo "expected TLC to report \"$expected\" for $config, but it passed" >&2; exit 1
  fi
  grep -q "$expected" "$meta/$config.log" || { cat "$meta/$config.log"; exit 1; }
  echo "found as expected"
}

must_pass PaymentLifecycle PaymentLifecycle
must_fail PaymentLifecycle PaymentLifecycleBuggy "Invariant NoDoubleCharge is violated"
# A settled payment has nothing left to do; being stuck is checked by the Settles liveness property.
must_pass Recovery Recovery -deadlock
must_fail Recovery RecoveryNoWriteAhead "Temporal properties were violated" -deadlock
must_fail Recovery RecoveryResendAfterWindow "Invariant NoDoubleExecution is violated" -deadlock
