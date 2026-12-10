#!/usr/bin/env bash
# Prints the CI areas a change touches as GitHub step outputs
# (engine, engine_stack, engine_compose, backend, frontend, notebook, deploy = true|false).
# engine_stack (the container-backed engine gates) runs only for engine code,
# not for the native-engine documents the conformance tests read.
#
# Every area runs for pushes, merge-queue runs, CI changes, an unreadable diff
# and any path this script does not classify. Documentation outside the code
# areas, the rebrand guard's own files and the rebrand scripts run nothing:
# the rebrand guard job checks them on every pull request.
set -euo pipefail

out="${GITHUB_OUTPUT:-/dev/stdout}"
engine=false engine_stack=false engine_compose=false backend=false frontend=false notebook=false deploy=false

all() {
  echo "changed areas: all ($1)"
  printf 'engine=true\nengine_stack=true\nengine_compose=true\nbackend=true\nfrontend=true\nnotebook=true\ndeploy=true\n' >>"$out"
  exit 0
}

[ "${EVENT:-}" = "pull_request" ] || all "event ${EVENT:-unknown}"
[ -n "${BASE:-}" ] && [ -n "${HEAD:-}" ] || all "no base or head"
files=$(git diff --name-only "$BASE...$HEAD") || all "diff failed"

while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in
    # Read only by the rebrand guard job, which runs on every pull request.
    .github/rebrand-guard/* | .github/scripts/rebrand_guard.py \
      | .github/scripts/test_rebrand_guard.py | scripts/rebrand/*) ;;
    .github/*) all "CI changed: $f" ;;
    engine/*) engine=true engine_stack=true ;;
    # The Rust engine's Compose profile (also a backend change).
    docker/lakespace-engine/* | docker/lakespace-gateway.Dockerfile | docker/docker-compose-engine.yml)
      engine_compose=true backend=true ;;
    # The lakespace-sql conformance tests read these documents.
    docs/architecture/native-engine/ADR-002-lakespace-sql-dialect.md \
      | docs/architecture/native-engine/grammar/*) engine=true ;;
    docker/notebook-runtime/*) notebook=true ;;
    # The production Compose template (deploy/production/README.md).
    deploy/* | scripts/prod-local-up.sh) deploy=true ;;
    # The frontend image (built and smoke-tested by the frontend image job).
    docker/frontend.Dockerfile | docker/frontend/*) frontend=true ;;
    backend/app/modules/viz/dataset_service.py | backend/app/proxy/* \
      | backend/app/modules/streams/gateway.py \
      | backend/app/sql_frontend/engine/* \
      | backend/tests/integration/test_lakespace_dataset_inspection.py \
      | backend/tests/integration/test_mysql_gateway_transactions.py \
      | backend/tests/integration/*_stack.py)
      backend=true engine_stack=true ;;
    backend/* | docker/* | docker-compose* | patches/* | dev.sh) backend=true ;;
    # The assistant loads these at process start.
    docs/sql_docs/*) backend=true ;;
    frontend/*) frontend=true ;;
    docs/* | *.md | .agents/* | skills/* | anti-slop/* | .devmesh/* | workspace/* \
      | .gitignore | .gitattributes | .dockerignore) ;;
    *) all "unclassified path: $f" ;;
  esac
done <<<"$files"

echo "changed areas: engine=$engine engine_stack=$engine_stack engine_compose=$engine_compose backend=$backend frontend=$frontend notebook=$notebook deploy=$deploy"
printf 'engine=%s\nengine_stack=%s\nengine_compose=%s\nbackend=%s\nfrontend=%s\nnotebook=%s\ndeploy=%s\n' \
  "$engine" "$engine_stack" "$engine_compose" "$backend" "$frontend" "$notebook" "$deploy" >>"$out"
