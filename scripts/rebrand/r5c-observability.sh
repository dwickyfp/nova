#!/usr/bin/env bash
# Rebrand R5c: metrics, dashboards, HTTP headers and Redis keys to LakeSpace.
#
# Repeatable and idempotent. Run it from the repository root on any branch,
# before or after merging the R5c commit, to apply the same renames to the
# branch's own changes:
#
#   scripts/rebrand/r5c-observability.sh
#
# What it renames:
#   * Prometheus metrics nova_* -> lakespace_* (the families the app exports:
#     HTTP, SQL, proxy, admission, scheduler, worker, migration worker, search,
#     service, metadata, streams, Dataviz, LakeStudio, LLM functions, engine
#     admin use), in the app, tests, Prometheus alerts, the dashboard
#     generator and the docs. Regenerate the dashboards afterwards (below).
#   * Dashboard and alert labels: "Nova | ..." titles, the "nova" tag, the
#     Grafana folder and provider name, and the Nova* alert names and groups.
#   * The response header X-Nova-Run-ID and the in-app drag types
#     application/x-nova-table and application/x-nova-dashboard-widget.
#   * Redis keys nova:<area>: -> lakespace:<area>: for every area the app
#     uses. Old keys are read once more by app/core/legacy_redis_keys.py
#     (sessions, worksheets, data tokens, delegated and job sessions) or moved
#     at start by the notebook key sweep; R5d removes both.
#
# What stays: deterministic UUID5 seeds and hashed resource keys
# (nova:mission:, nova:task_run:, nova:ml:training:, nova:ml:version:),
# nova:// URIs, reviewer ids such as nova:vocabulary, dashboard UIDs, file
# names and URL slugs (bookmarks), the X-Nova-Internal-Token header the
# StarRocks Java UDF sends (W5), Prometheus job and Compose service names
# (R5b), PostgreSQL role names (nova_meta_*, W5), frontend event and storage
# names (frontend phase). Lines marked `rebrand-r5c: keep` (or an earlier
# phase's keep) are skipped, and history (reports, specs, research, applied
# migrations) is left alone.
set -euo pipefail

[ -d .git ] || [ -f .git ] || { echo "run from the repository root" >&2; exit 1; }

METRIC='nova_(?=(?:http_request|sql_quer|dataviz_(?:read|scheduled_export)|engine_admin_uses'
METRIC+='|llm_function_(?:request|token)|metadata_(?:ready|writes_paused)|migration_worker_'
METRIC+='|proxy_(?:connections|expected|listener|queries)|query_admission_|report_widget_results'
METRIC+='|scheduler_|search_|service_(?:up|last_heartbeat)|stream_(?:backlog|capture|consumptions'
METRIC+='|read_|reads|reducer|retention|source_blocks|sources|stale|tasks_not|trigger)|streams\b'
METRIC+='|studio_(?:first_useful|workflow_)|worker_(?:active|job|queue|reconciliation)))'
REDIS='nova:(?=(?:jobs:wakeup|scheduler:leader|tasks:graph_runs|workers:heartbeats|session:'
REDIS+='|worksheet_session:|control-plane:|bi:|nb:|task:|artifacts:|harness-experiment:'
REDIS+='|auto:event:|intelligence:|agent-run:|catalog:(?:refresher|visible)|news:'
REDIS+='|migration:job-session:|ml:job-session:|monitoring:|routine-load:|stream:source-lock:'
REDIS+='|viz:presence|workspace-objects:|autopilot:|test:|smoke:|acceptance:))'
export METRIC REDIS

HISTORY=(
  ':!docs/reports/**' ':!docs/benchmarks/**' ':!docs/research/**' ':!docs/proposals/**'
  ':!docs/architecture/native-engine/C1_EXIT_REPORT.md'
  ':!docs/testing/**' ':!docs/specs/**' ':!docs/architecture/*/source/**'
  ':!backend/metadata_migrations/**' ':!backend/migrations/**' ':!engine/crates/*/migrations/**'
  ':!scripts/rebrand/**' ':!.github/rebrand-guard/**' ':!.github/scripts/*rebrand_guard.py'
  ':!backend/app/core/legacy_redis_keys.py' ':!backend/app/modules/notebooks/runtime/key_sweep.py'
  ':!backend/tests/unit/test_legacy_redis_keys.py'
)
KEEP='rebrand-r(?:1|2|3[a-z]?|5[ac]): keep'
export KEEP

rename() {  # $1: perl pattern that selects files; rest: perl substitutions
  local find=$1; shift
  { git grep -lzP "$find" -- . "${HISTORY[@]}" || true; } \
    | xargs -0 -r perl -pi -e "next if /\$ENV{KEEP}/; $*"
}

rename "(?<![\\w/.-])$REDIS" 's/(?<![\w\/.-])$ENV{REDIS}/lakespace:/g;'
rename "\\b$METRIC" 's/\b$ENV{METRIC}/lakespace_/g;'
rename 'X-Nova-Run-ID|x-nova-(?:table|dashboard-widget)\b' \
  's/X-Nova-Run-ID/X-LakeSpace-Run-ID/g; s/x-nova-(table|dashboard-widget)\b/x-lakespace-$1/g;'

# Dashboard and alert labels, in the observability sources only.
OBS=(docker/observability/build_dashboards.py docker/observability/prometheus/alerts.yml
     docker/observability/grafana/provisioning/dashboards/nova.yml)
perl -pi -e '
  next if /$ENV{KEEP}/;
  s/"Nova \| /"LakeSpace | /g;
  s/\*\*Nova operations\*\*/**LakeSpace operations**/g;
  s/"tags": \["nova",/"tags": ["lakespace",/g;
  s/^(\s*- name: )Nova observability$/$1LakeSpace observability/;
  s/^(\s*folder: )Nova$/$1LakeSpace/;
  s/^(\s*- alert: )Nova(?=[A-Z])/$1LakeSpace/;
  s/^(\s*- name: )nova-(availability|performance)\b/$1lakespace-$2/;
  # Queries the generator splits across string literals mid-name.
  s/\(rate\(nova_(http_r|sql_q|mi)"$/(rate(lakespace_$1"/;
' "${OBS[@]}"

# Longer names can unsort an import block; lines past 100 columns are left to
# the author (ruff E501 on the changed files says where).
if [ -x backend/.venv/bin/ruff ]; then
  (cd backend && git diff HEAD --name-only --relative -- '*.py' \
    | xargs -r .venv/bin/ruff check -q --select I --fix >/dev/null 2>&1) || true
fi
echo "R5c renames applied. Regenerate the dashboards with:"
echo "  python3 docker/observability/build_dashboards.py"
echo "then review with git diff --stat and ruff check on the changed files."
