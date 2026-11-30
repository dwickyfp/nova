#!/usr/bin/env bash
# Runs Cargo through cargo-gc so engine/target stays compact: after the
# command, cargo-gc removes build units no recent build used (settings in
# engine/.cargo/config.toml). Without cargo-gc installed, runs plain Cargo
# and says how to install it. See engine/README.md, "Keep target/ small".
#
#   scripts/cargo.sh test --workspace --locked
#   scripts/cargo.sh clippy --workspace --all-targets --locked -- -D warnings
set -euo pipefail

# The cargo-gc commit the engine docs pin.
CARGO_GC_REV=44c187148a2137320196a33d8504b9b00f2fb7af

if cargo gc --version >/dev/null 2>&1; then
  exec cargo gc "$@"
fi
echo "cargo-gc is not installed; running plain cargo. Install it with:" >&2
echo "  cargo install --git https://github.com/leostera/cargo-gc --rev $CARGO_GC_REV --locked" >&2
exec cargo "$@"
