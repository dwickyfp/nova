#!/usr/bin/env bash
# Rebrand R1: engine contracts that are not live yet (Nova -> LakeSpace).
#
# Repeatable and idempotent. Run it from the repository root on any branch
# (before or after rebasing onto the R1 commit) to apply the same renames to
# the branch's own changes:
#
#   scripts/rebrand/r1-engine-contracts.sh               # rename in tracked files
#   scripts/rebrand/r1-engine-contracts.sh --env-file F  # rename keys in an env file
#
# What it renames (no aliases; nothing here is in the product path before W5):
#   * the 31 engine error codes NOVA_* -> LAKESPACE_* (SQLSTATE and errno unchanged)
#   * Flight/gRPC error metadata nova-<field> -> lakespace-<field>
#   * NOVA_ERRNO -> LAKESPACE_ERRNO, app/proxy/nova_errors.py -> engine_errors.py
#   * gateway metrics nova_gateway_* -> lakespace_gateway_*, DR restore
#     databases nova_dr_* -> lakespace_dr_*
#   * identity assertion iss/aud/typ nova-app, nova-gateway, nova-assertion+jwt
#   * engine env NOVA_ENGINE_*, NOVA_CATALOG_{NAME,POLARIS_URI,S3_ENDPOINT},
#     NOVA_GATEWAY_*, NOVA_DR_*, and the MySQL proxy test env NOVA_PROXY_E2E_* -> LAKESPACE_*
#   * "the Nova MySQL proxy" -> "the LakeSpace MySQL proxy"
# NOVA_STREAM_HAS_DATA was removed by hand in the same change (use
# SYSTEM$STREAM_HAS_DATA); this script does not touch it.
#
# Lines marked `rebrand-r1: keep` (old names kept on purpose, for example to
# refuse them) are skipped. History is left alone: reports, benchmarks, research, proposals, specs,
# imported source specs, applied migrations and this directory.
set -euo pipefail

CODES='SYNTAX_ERROR|FEATURE_UNSUPPORTED|COLUMN_NOT_FOUND|TYPE_MISMATCH|PERMISSION_DENIED'
CODES+='|RESOURCE_EXHAUSTED|QUERY_CANCELLED|STORAGE_UNAVAILABLE|CATALOG_CONFLICT'
CODES+='|COMMIT_OUTCOME_UNKNOWN|STREAM_STALE|SNAPSHOT_EXPIRED|UNSUPPORTED_ICEBERG_VERSION'
CODES+='|OBJECT_NOT_FOUND|OBJECT_EXISTS|AMBIGUOUS_NAME|DEPENDENT_OBJECTS|SYNONYM_NOT_ALLOWED'
CODES+='|INVALID_PROPERTY|PROPERTY_CONFLICT|DML_NONDETERMINISTIC|DDL_IN_TRANSACTION'
CODES+='|TRANSACTION_ABORTED|SERIALIZATION_CONFLICT|NUMERIC_OUT_OF_RANGE|DIVISION_BY_ZERO'
CODES+='|INVALID_CAST|CONSTRAINT_VIOLATION|VALUE_TOO_LONG|INTERNAL_ERROR|NOPE|TIMEOUT'
FIELDS='code|sqlstate|line|column|statement-index|query-id|retryable|commit-outcome|hint|feature-id'
ENV='NOVA_(?=ENGINE_\w|CATALOG_(?:NAME|POLARIS_URI|S3_ENDPOINT)\b|GATEWAY_\w|DR_\w|PROXY_E2E_\w)'
export CODES FIELDS ENV

# Keys of env files (KEY=value lines) only.
if [ "${1:-}" = "--env-file" ]; then
  file=${2:?usage: $0 --env-file <path>}
  perl -pi -e 's/^(\s*(?:export\s+)?)$ENV{ENV}/$1LAKESPACE_/' "$file"
  echo "renamed engine env keys in $file"
  exit 0
fi

[ -d .git ] || [ -f .git ] || { echo "run from the repository root" >&2; exit 1; }

# 1. Files.
move() { if [ -e "$1" ]; then git mv "$1" "$2"; fi; }
move backend/app/proxy/nova_errors.py backend/app/proxy/engine_errors.py
move backend/tests/unit/test_proxy_nova_errors.py backend/tests/unit/test_proxy_engine_errors.py

# 2. Contents.
PATTERN="\\bNOVA_($CODES)\\b|\\bnova-($FIELDS)\\b|NOVA_ERRNO|nova_errors|nova_gateway_(?!error\\b)"
PATTERN+="|\\bnova_dr_|nova-app\\b|nova-assertion|\"nova-gateway\"|\\b$ENV|Nova MySQL proxy"
PATTERN+='|`nova-\*`|<nova-code>|`aud`|NOVA_FIELDS|starts_with\("`NOVA_"\)|nova-<name>|"nova-\{(name)?\}|let prefix = "nova-";'
git grep -lzP "$PATTERN" -- . \
  ':!docs/reports/**' ':!docs/benchmarks/**' ':!docs/research/**' ':!docs/proposals/**' \
  ':!docs/testing/**' ':!docs/specs/**' ':!docs/architecture/*/source/**' \
  ':!backend/metadata_migrations/**' ':!backend/migrations/**' ':!engine/crates/*/migrations/**' \
  ':!scripts/rebrand/**' ':!.github/rebrand-guard/**' ':!.github/scripts/*rebrand_guard.py' ':!backend/coverage.xml' \
  | xargs -0 perl -pi -e '
    next if /rebrand-r1: keep/;
    s/\bNOVA_($ENV{CODES})\b/LAKESPACE_$1/g;
    s/<nova-code>/<code>/g;
    s/\bnova-($ENV{FIELDS})\b/lakespace-$1/g;
    s/`nova-\*`/`lakespace-*`/g;
    s/starts_with\("`NOVA_"\)/starts_with("`LAKESPACE_")/g;
    s/\bNOVA_ERRNO\b/LAKESPACE_ERRNO/g;
    s/\bNOVA_FIELDS\b/ERROR_FIELDS/g;
    s/\bnova-<name>/lakespace-<name>/g;
    s/f"nova-\{name\}/f"lakespace-{name}/g;
    s/\blet prefix = "nova-";/let prefix = "lakespace-";/g;
    s/format!\("nova-\{\}", name/format!("lakespace-{}", name/g;
    s/\btest_proxy_nova_errors\b/test_proxy_engine_errors/g;
    s/\bnova_errors\b/engine_errors/g;
    s/(?:\b|(?<=\\n))nova_gateway_(?!error\b)/lakespace_gateway_/g;
    s/(?:\b|(?<=\\n))nova_dr_/lakespace_dr_/g;
    s/(?<!-)\bnova-app\b/lakespace-app/g;
    s/\bnova-assertion\+jwt\b/lakespace-assertion+jwt/g;
    s/("aud"[\])]?\??\s*(?:!=|==|:|=>)\s*)"nova-gateway"/$1"lakespace-gateway"/g;
    s/\b(AUDIENCE\s*=\s*)"nova-gateway"/$1"lakespace-gateway"/g;
    s/(\|\s*`aud`\s*\|\s*`)nova-gateway`/$1lakespace-gateway`/g;
    s/\b$ENV{ENV}/LAKESPACE_/g;
    s/\bNova MySQL proxy\b/LakeSpace MySQL proxy/g;
  '
# Longer names can push Rust lines past rustfmt's width.
if command -v cargo >/dev/null; then (cd engine && cargo fmt); fi
echo "R1 renames applied; review with: git diff --stat"
