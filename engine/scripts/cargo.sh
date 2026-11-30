#!/usr/bin/env bash
# Runs Cargo through cargo-gc so engine/target stays compact: after the
# command, cargo-gc removes build units no recent build used (settings in
# engine/.cargo/config.toml), and this script removes superseded test and
# binary executables, which cargo-gc keeps. Without cargo-gc installed, runs
# plain Cargo and says how to install it. See engine/README.md, "Keep
# target/ small".
#
#   scripts/cargo.sh test --workspace --locked
#   scripts/cargo.sh clippy --workspace --all-targets --locked -- -D warnings
set -euo pipefail

# The cargo-gc commit the engine docs pin.
CARGO_GC_REV=44c187148a2137320196a33d8504b9b00f2fb7af

ENGINE="$(cd "$(dirname "$0")/.." && pwd)"

# Each code change links a new copy of a test or binary executable under a
# new hash in target/debug/deps (`<name>-<16 hex>`, plus `.dSYM` on macOS);
# cargo-gc never removes binaries. Keeps the newest copy of each target and
# removes the older ones with their debug info and dep-info. A target is the
# name plus its root source file from the dep-info, since every crate's
# integration tests are named `it` and a crate's lib tests and binary can
# share a name. Removing one only costs a relink.
prune_executables() {
  local deps="${CARGO_TARGET_DIR:-$ENGINE/target}/debug/deps"
  [ -d "$deps" ] || return 0
  local seen="|" name key root freed=0
  # Newest first, so the first file of each target is the one kept.
  while IFS= read -r name; do
    [ -f "$deps/$name" ] && [ -x "$deps/$name" ] || continue
    root=""
    if [ -f "$deps/$name.d" ]; then
      root="$(head -n 1 "$deps/$name.d" | awk '{print $2}')"
    fi
    key="${name%-*} $root"
    case "$seen" in
    *"|$key|"*)
      rm -rf -- "$deps/$name" "$deps/$name.dSYM" "$deps/$name.d"
      freed=$((freed + 1))
      ;;
    *) seen="$seen$key|" ;;
    esac
  done < <(ls -t "$deps" | grep -E '^[A-Za-z0-9_]+-[0-9a-f]{16}$' || true)
  if [ "$freed" -gt 0 ]; then
    echo "cargo.sh: removed $freed superseded executables from $deps" >&2
  fi
}

status=0
if cargo gc --version >/dev/null 2>&1; then
  cargo gc "$@" || status=$?
else
  echo "cargo-gc is not installed; running plain cargo. Install it with:" >&2
  echo "  cargo install --git https://github.com/leostera/cargo-gc --rev $CARGO_GC_REV --locked" >&2
  cargo "$@" || status=$?
fi
prune_executables
exit "$status"
