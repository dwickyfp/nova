#!/bin/sh
# Fails when an integration test would silently not compile: in a crate with
# `autotests = false`, a file directly under tests/ is not a test target, and
# a file beside a test binary's main.rs runs only if main.rs declares it.
set -eu
cd "$(dirname "$0")/.."
status=0
for manifest in crates/*/Cargo.toml; do
  grep -Eq '^autotests *= *false' "$manifest" || continue
  dir=$(dirname "$manifest")
  for f in "$dir"/tests/*.rs; do
    [ -e "$f" ] || continue
    echo "$f: not compiled (autotests = false); move it into a test binary under tests/<name>/ and declare it there"
    status=1
  done
  for main in "$dir"/tests/*/main.rs; do
    [ -e "$main" ] || continue
    for f in "$(dirname "$main")"/*.rs; do
      name=$(basename "$f" .rs)
      [ "$name" = main ] && continue
      grep -Eq "^(pub )?mod $name;" "$main" && continue
      echo "$f: not declared in $main (add 'mod $name;')"
      status=1
    done
  done
done
exit $status
