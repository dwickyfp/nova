#!/usr/bin/env bash
# Prints the CI areas a change touches as GitHub step outputs
# (engine, backend, frontend, notebook = true|false).
#
# Every area runs for pushes, merge-queue runs, CI changes, an unreadable diff
# and any path this script does not classify. Documentation outside the code
# areas runs nothing.
set -euo pipefail

out="${GITHUB_OUTPUT:-/dev/stdout}"
engine=false backend=false frontend=false notebook=false

all() {
  echo "changed areas: all ($1)"
  printf 'engine=true\nbackend=true\nfrontend=true\nnotebook=true\n' >>"$out"
  exit 0
}

[ "${EVENT:-}" = "pull_request" ] || all "event ${EVENT:-unknown}"
[ -n "${BASE:-}" ] && [ -n "${HEAD:-}" ] || all "no base or head"
files=$(git diff --name-only "$BASE...$HEAD") || all "diff failed"

while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in
    .github/*) all "CI changed: $f" ;;
    engine/*) engine=true ;;
    # The engine conformance tests read these documents.
    docs/architecture/native-engine/*) engine=true ;;
    docker/notebook-runtime/*) notebook=true ;;
    backend/* | docker/* | docker-compose* | patches/* | dev.sh) backend=true ;;
    # The assistant loads these at process start.
    docs/sql_docs/*) backend=true ;;
    frontend/*) frontend=true ;;
    docs/* | *.md | .agents/* | skills/* | anti-slop/* | .devmesh/* | workspace/* \
      | .gitignore | .gitattributes | .dockerignore) ;;
    *) all "unclassified path: $f" ;;
  esac
done <<<"$files"

echo "changed areas: engine=$engine backend=$backend frontend=$frontend notebook=$notebook"
printf 'engine=%s\nbackend=%s\nfrontend=%s\nnotebook=%s\n' \
  "$engine" "$backend" "$frontend" "$notebook" >>"$out"
