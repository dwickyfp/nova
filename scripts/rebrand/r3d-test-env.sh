#!/usr/bin/env bash
# Rebrand R3d: test, benchmark and script settings NOVA_* -> LAKESPACE_*.
#
# Repeatable and idempotent. Run it from the repository root on any branch,
# before or after merging the R3d commit, to apply the same renames to the
# branch's own changes:
#
#   scripts/rebrand/r3d-test-env.sh               # rename in tracked files
#   scripts/rebrand/r3d-test-env.sh --env-file F  # rename keys in an env file
#
# What it renames (settings that only tests, benchmarks, live checks and
# helper scripts read; no fallback, and the backend test session refuses the
# old names):
#   * the families NOVA_{TEST,BENCH,ORCH,SMOKE,SQL_TEST,LIVE,RUN_LIVE,
#     INTELLIGENCE,BROWSER,KILL_PROBE,CUSTOM_SQL,QA,STUDIO,STREAM_GATE,
#     MIGRATION_SOURCE,SHARED_DATA,CATALOG_E2E,FRONTEND_RANGER,GOVERNED,
#     ONTOLOGY_EVIDENCE,AUTOPILOT_FIXTURE,RETAIL_LAB,ADMIN_TEST}_*
#   * NOVA_BENCH, NOVA_AI_CASES, NOVA_GRAMMAR_CASES, NOVA_RECONCILE_PROBE,
#     NOVA_POLICY_DECISIONS_BIN, NOVA_POLICY_EQUIVALENCE_SEEDS,
#     NOVA_RANGER_ORACLE, NOVA_EQUIVALENCE_REPORT, NOVA_INSPECT_TEST_CATALOG
#   * the live-check script settings NOVA_{API,API_URL,USER,PASSWORD,ROLE,
#     ACCESS_TOKEN,ADMIN_USER,ADMIN_PASSWORD}
#   * NOVA_NEVA_SQL_PLANNING_RANGER_ACCEPTANCE ->
#     LAKESPACE_ASTRO_SQL_PLANNING_RANGER_ACCEPTANCE
#
# What stays: runtime settings, including NOVA_METADATA_* and the metrics
# ports (R5); StarRocks database, user and role names such as NOVA_TPCH_LAB,
# NOVA_TASK_DEMO, NOVA_FK_SP_HR_1 and NOVA_ADMIN (W5); Python constants such
# as NOVA_SCHEMA and the grammar markers (R3a); the planner principal
# NOVA_PLANNER_CLIENT_* (W5); document IDs. Lines marked
# `rebrand-r3d: keep` (or an earlier phase's keep) are skipped, and history
# (reports, specs, research, applied migrations) is left alone.
set -euo pipefail

FAMILIES='TEST|BENCH|ORCH|SMOKE|SQL_TEST|LIVE|RUN_LIVE|INTELLIGENCE|BROWSER|KILL_PROBE|CUSTOM_SQL'
FAMILIES+='|QA|STUDIO|STREAM_GATE|MIGRATION_SOURCE|SHARED_DATA|CATALOG_E2E|FRONTEND_RANGER'
FAMILIES+='|GOVERNED|ONTOLOGY_EVIDENCE|AUTOPILOT_FIXTURE|RETAIL_LAB|ADMIN_TEST'
NAMES='BENCH|AI_CASES|GRAMMAR_CASES|RECONCILE_PROBE|POLICY_DECISIONS_BIN|POLICY_EQUIVALENCE_SEEDS'
NAMES+='|RANGER_ORACLE|EQUIVALENCE_REPORT|INSPECT_TEST_CATALOG'
NAMES+='|API|API_URL|USER|PASSWORD|ROLE|ACCESS_TOKEN|ADMIN_USER|ADMIN_PASSWORD'
# One regular expression for the old prefix, followed by what makes it a test setting.
OLD="NOVA_(?=(?:$FAMILIES)_[A-Z0-9*]|(?:$NAMES)\\b)"
export OLD

if [ "${1:-}" = "--env-file" ]; then
  file=${2:?usage: $0 --env-file <path>}
  perl -pi -e '
    s/^(\s*(?:export\s+)?)NOVA_NEVA_SQL_PLANNING_RANGER_ACCEPTANCE=/$1LAKESPACE_ASTRO_SQL_PLANNING_RANGER_ACCEPTANCE=/;
    s/^(\s*(?:export\s+)?)$ENV{OLD}/$1LAKESPACE_/;
  ' "$file"
  echo "renamed test settings in $file"
  exit 0
fi

[ -d .git ] || [ -f .git ] || { echo "run from the repository root" >&2; exit 1; }

{ git grep -lzP "\\b$OLD|\\bNOVA_NEVA_SQL_PLANNING_RANGER_ACCEPTANCE\\b" -- . \
  ':!docs/reports/**' ':!docs/benchmarks/**' ':!docs/research/**' ':!docs/proposals/**' \
  ':!docs/testing/**' ':!docs/specs/**' ':!docs/architecture/*/source/**' \
  ':!backend/metadata_migrations/**' ':!backend/migrations/**' ':!engine/crates/*/migrations/**' \
  ':!scripts/rebrand/**' ':!.github/rebrand-guard/**' ':!.github/scripts/*rebrand_guard.py' \
  || true; } | xargs -0 -r perl -pi -e '
    next if /rebrand-r(?:1|2|3[a-z]?): keep/;
    s/\bNOVA_NEVA_SQL_PLANNING_RANGER_ACCEPTANCE\b/LAKESPACE_ASTRO_SQL_PLANNING_RANGER_ACCEPTANCE/g;
    s/\b$ENV{OLD}/LAKESPACE_/g;
  '

# Longer names can unsort an import block; lines past 100 columns are left to
# the author (ruff E501 on the changed files says where).
if [ -x backend/.venv/bin/ruff ]; then
  (cd backend && git diff HEAD --name-only --relative -- '*.py' \
    | xargs -r .venv/bin/ruff check -q --select I --fix >/dev/null 2>&1) || true
fi
echo "R3d renames applied; review with: git diff --stat, then ruff check on the changed files"
