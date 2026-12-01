#!/usr/bin/env bash
# DISC-003/004 compile matrix. Each cell is an isolated probe crate with its own
# lockfile. A cell passes only when `cargo check` succeeds AND the resolved graph
# holds exactly one `datafusion` major and one `arrow-array` major.
#
# Usage: engine/research/matrix/run-matrix.sh [cell-dir ...]
# Output: engine/research/matrix/results/<cell>.{tree,check}.log and results/SUMMARY.md
set -u
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$here/../../target/matrix}"
mkdir -p results
cells=("$@")
if [ ${#cells[@]} -eq 0 ]; then cells=(m*/); fi

for cell in "${cells[@]}"; do
  cell="${cell%/}"
  echo "== $cell"
  (
    cd "$cell"
    cargo generate-lockfile >/dev/null 2>&1 || true
    {
      echo "# resolved engine crates (cargo tree -e normal --prefix none)"
      cargo tree -e normal --prefix none 2>&1 \
        | grep -oE "^(datafusion|datafusion-proto|arrow-array|arrow-flight|parquet|object_store|ballista-core|iceberg|iceberg-datafusion) v[0-9][^ ]*( \([^)]*\))?" \
        | sort -u
    } > "../results/$cell.tree.log"
    cargo check --quiet --message-format short > "../results/$cell.check.log" 2>&1
    echo "exit=$?" >> "../results/$cell.check.log"
  )
done

{
  echo "| cell | datafusion | arrow-array | cargo check | errors (first) |"
  echo "|---|---|---|---|---|"
  for f in results/m*.check.log; do
    cell="$(basename "$f" .check.log)"
    df="$(grep -oE "^datafusion v[0-9.]+" "results/$cell.tree.log" | sort -u | tr '\n' ' ')"
    ar="$(grep -oE "^arrow-array v[0-9.]+" "results/$cell.tree.log" | sort -u | tr '\n' ' ')"
    ex="$(grep -oE "exit=[0-9]+" "$f")"
    err="$(grep -m1 -E "error(\[E[0-9]+\])?:" "$f" | cut -c1-140 | tr '|' '/')"
    echo "| $cell | $df | $ar | $ex | $err |"
  done
} > results/SUMMARY.md
cat results/SUMMARY.md
