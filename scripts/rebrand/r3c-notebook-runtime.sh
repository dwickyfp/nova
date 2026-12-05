#!/usr/bin/env bash
# Rebrand R3c: the notebook runtime and its Python package.
#   nova_runtime -> lakespace_runtime, novaduck -> lakespace (K2).
#
# Repeatable and idempotent. Run it from the repository root on any branch,
# before or after merging the R3c commit, to apply the same renames to the
# branch's own changes:
#
#   scripts/rebrand/r3c-notebook-runtime.sh
#
# What it renames (names only; the runtime stays Python):
#   * docker/notebook-runtime/nova_runtime/ -> lakespace_runtime/, its module
#     novaduck.py -> lakespace.py, and the package novaduck/ -> lakespace/
#     (`import lakespace`, `lakespace.connect()`);
#   * NovaConnection / NovaError -> LakeSpaceConnection / LakeSpaceError in
#     the runtime;
#   * the worker's kernel prelude alias __nova__ -> __lakespace__;
#   * every other mention of nova_runtime or novaduck: kernel tests, backend
#     callers and tests, the assistant skill library, /docs (the page
#     notebooks/03-novaduck.md becomes 03-lakespace.md), the docs example
#     notebook, architecture docs and guides.
#
# What stays: the one-release `novaduck` shim (docker/notebook-runtime/compat/,
# added by the R3c commit) and lines marked `rebrand-r3c: keep` (or an earlier
# phase's keep), so saved notebooks with `import novaduck` keep working; the
# DuckDB catalog alias `nova` and the stored platform owner `__nova__`, which
# saved notebooks and metadata use; `/opt/nova` and the image name (R5);
# history (reports, specs, research, proposals, testing evidence).
set -euo pipefail

[ -d .git ] || [ -f .git ] || { echo "run from the repository root" >&2; exit 1; }
NB=docker/notebook-runtime

move() {  # move the tracked files under $1 to $2, while git does not track $2 yet
  [ -n "$(git ls-files -- "$1")" ] && [ -z "$(git ls-files -- "$2")" ] || return 0
  # File by file, so a leftover untracked folder (__pycache__) at $2 is no obstacle.
  git ls-files -z -- "$1" | while IFS= read -r -d '' file; do
    target="$2${file#"$1"}"
    mkdir -p "$(dirname "$target")"
    git mv "$file" "$target"
  done
}
move "$NB/nova_runtime" "$NB/lakespace_runtime"
move "$NB/lakespace_runtime/novaduck.py" "$NB/lakespace_runtime/lakespace.py"
# The old package becomes lakespace/. The shim, compat/novaduck.py, comes with
# the R3c commit.
move "$NB/novaduck" "$NB/lakespace"
move frontend/src/features/docs/content/notebooks/03-novaduck.md \
     frontend/src/features/docs/content/notebooks/03-lakespace.md
move docs/examples/novaduck-tour.ipynb docs/examples/lakespace-tour.ipynb

HISTORY=(':!docs/reports/**' ':!docs/benchmarks/**' ':!docs/research/**' ':!docs/proposals/**'
         ':!docs/testing/**' ':!docs/specs/**' ':!docs/architecture/*/source/**'
         ':!backend/metadata_migrations/**' ':!backend/migrations/**'
         ':!scripts/rebrand/**' ':!.github/rebrand-guard/**' ':!.github/scripts/*rebrand_guard.py'
         ":!$NB/compat/**")

{ git grep -lzP '\bnova_runtime\b|(?<![A-Za-z0-9])novaduck(?![A-Za-z0-9])' -- . "${HISTORY[@]}" \
  || true; } | xargs -0 -r perl -pi -e '
    next if /rebrand-r(?:1|2|3[a-z]?): keep/;
    s/\bnova_runtime\b/lakespace_runtime/g;
    s/(?<![A-Za-z0-9])novaduck(?![A-Za-z0-9])/lakespace/g;
  '

# Runtime types, only where they are defined and used.
{ git grep -lzP '\bNova(?:Connection|Error)\b' -- "$NB" ":!$NB/compat/**" || true; } \
  | xargs -0 -r perl -pi -e '
    next if /rebrand-r(?:1|2|3[a-z]?): keep/;
    s/\bNova(Connection|Error)\b/LakeSpace$1/g;
  '
# The prelude alias where code is sent or matched: `__nova__.f(`, `__nova__\.`.
{ git grep -lzP '\b__nova__(?=\\?\.)' -- backend/app/modules/notebooks backend/app/modules/task_orchestration \
    backend/tests || true; } | xargs -0 -r perl -pi -e '
    s/\bimport lakespace_runtime as __nova__\b/import lakespace_runtime as __lakespace__/;
    s/\b__nova__(?=\\?\.)/__lakespace__/g;
  '

# A renamed import can unsort its block.
if [ -x backend/.venv/bin/ruff ]; then
  (git diff HEAD --name-only -- '*.py' \
    | xargs -r backend/.venv/bin/ruff check -q --select I --fix >/dev/null 2>&1) || true
fi
echo "R3c renames applied; review with: git diff --stat -M, then ruff check on the changed files"
