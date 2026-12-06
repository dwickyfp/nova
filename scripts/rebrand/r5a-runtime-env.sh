#!/usr/bin/env bash
# Rebrand R5a: runtime settings NOVA_* -> LAKESPACE_*.
#
# Repeatable and idempotent. Run it from the repository root on any branch,
# before or after merging the R5a commit, to apply the same renames to the
# branch's own changes:
#
#   scripts/rebrand/r5a-runtime-env.sh                       # tracked files
#   scripts/rebrand/r5a-runtime-env.sh --env-file F          # KEY=value file
#   scripts/rebrand/r5a-runtime-env.sh --deployment-file F   # Compose deployment file
#
# The file modes rename setting keys and ${NOVA_...} references only. Values,
# secrets among them, are neither printed nor changed, and the file keeps its
# permissions. They print the names they renamed.
#
# What it renames (settings the API, workers, proxy, scheduler, notebook
# runtime, deployment and dev tooling read; there is no fallback, and a
# process that still sees an old name refuses to start, naming each key and
# its replacement):
#   * the families NOVA_{METADATA,METRICS,POLARIS,LAKE,ASSERTION}_*
#   * NOVA_SECRET_KEY, NOVA_FERNET_KEY, NOVA_CONFIG_PATH, NOVA_PROCESS_ROLE,
#     NOVA_ENGINE, NOVA_TIMEZONE, NOVA_INTERNAL_TOKEN,
#     NOVA_INTERNAL_TRUSTED_PROXY, NOVA_OPENSANDBOX_API_KEY,
#     NOVA_{API,API_TLS,WEB,MYSQL}_PORT, NOVA_TLS_CERT_DIR,
#     NOVA_CATALOG_DB_ADMIN_PASSWORD, NOVA_DUCKDB_EXTENSION_DIR,
#     NOVA_{SEMANTIC,MEMORY}_EMBEDDING_ALIAS, NOVA_SEMANTIC_CATALOG_TOKENS,
#     NOVA_WORKER_PARENT_PID, NOVA_{WEB,QUERY}_API_URL, NOVA_UI_URL,
#     NOVA_SQL_MYSQL_CLI_HOST, NOVA_MAP_BENCHMARK_OUTPUT
#
# What stays: setting values (NOVA_ENGINE=nova selects the native engine);
# the engine settings renamed in R1/R2 and the test settings of R3d; the
# planner principal NOVA_PLANNER_CLIENT_* (W5); StarRocks names such as
# NOVA_SYSTEM and NOVA_DEMO (W5); prompt markers and code constants such as
# NOVA_CATALOG_METADATA or NOVA_ARTIFACT; document IDs. Lines marked
# `rebrand-r5a: keep` (or an earlier phase's keep) are skipped, and history
# (reports, specs, research, applied migrations) is left alone.
#
# The same lists live in backend/app/core/renamed_settings.py, which refuses
# the old names at start; a unit test keeps the two equal.
set -euo pipefail

FAMILIES='METADATA|METRICS|POLARIS|LAKE|ASSERTION'
NAMES='SECRET_KEY|FERNET_KEY|CONFIG_PATH|PROCESS_ROLE|ENGINE|TIMEZONE|INTERNAL_TOKEN'
NAMES+='|INTERNAL_TRUSTED_PROXY|OPENSANDBOX_API_KEY|API_PORT|API_TLS_PORT|WEB_PORT|MYSQL_PORT'
NAMES+='|TLS_CERT_DIR|CATALOG_DB_ADMIN_PASSWORD|DUCKDB_EXTENSION_DIR|SEMANTIC_EMBEDDING_ALIAS'
NAMES+='|MEMORY_EMBEDDING_ALIAS|SEMANTIC_CATALOG_TOKENS|WORKER_PARENT_PID|WEB_API_URL'
NAMES+='|QUERY_API_URL|UI_URL|SQL_MYSQL_CLI_HOST|MAP_BENCHMARK_OUTPUT'
# The old prefix, followed by what makes it a runtime setting.
OLD="NOVA_(?=(?:$FAMILIES)_|(?:$NAMES)\\b)"
export OLD

rename_file() {  # $1: env | deployment; $2: path. Keys and references only.
  python3 - "$1" "$2" <<'PY'
import os, re, sys, tempfile
mode, path = sys.argv[1], sys.argv[2]
old = os.environ["OLD"]
if mode == "env":
    key = re.compile(rf"^(\s*(?:export\s+)?){old}(?=\w*\s*=)", re.M)
else:
    # A mapping key (`NOVA_X:`), a list item (`- NOVA_X=`) or a reference.
    key = re.compile(rf"^(\s*(?:-\s*)?[\"']?){old}(?=\w*[\"']?\s*[:=])", re.M)
ref = re.compile(rf"(\$\{{?){old}")
with open(path, encoding="utf-8") as handle:
    text = handle.read()
names: set[str] = set()


def rename(match: re.Match[str]) -> str:
    names.add(re.match(r"NOVA_\w+", match.string[match.end(1):]).group(0))
    return match.group(1) + "LAKESPACE_"


new = ref.sub(rename, key.sub(rename, text))
if new != text:
    mode_bits = os.stat(path).st_mode & 0o7777
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)), prefix=".r5a-")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(new)
    os.chmod(tmp, mode_bits)
    os.replace(tmp, path)
print(f"renamed {len(names)} setting name(s) in {path}" + (": " + ", ".join(sorted(names)) if names else ""))
PY
}

case "${1:-}" in
  --env-file) rename_file env "${2:?usage: $0 --env-file <path>}"; exit 0 ;;
  --deployment-file) rename_file deployment "${2:?usage: $0 --deployment-file <path>}"; exit 0 ;;
esac

[ -d .git ] || [ -f .git ] || { echo "run from the repository root" >&2; exit 1; }

{ git grep -lzP "\\b$OLD" -- . \
  ':!docs/reports/**' ':!docs/benchmarks/**' ':!docs/research/**' ':!docs/proposals/**' \
  ':!docs/testing/**' ':!docs/specs/**' ':!docs/architecture/*/source/**' \
  ':!backend/metadata_migrations/**' ':!backend/migrations/**' ':!engine/crates/*/migrations/**' \
  ':!scripts/rebrand/**' ':!.github/rebrand-guard/**' ':!.github/scripts/*rebrand_guard.py' \
  || true; } | xargs -0 -r perl -pi -e '
    next if /rebrand-r(?:1|2|3[a-z]?|5a): keep/;
    s/\b$ENV{OLD}/LAKESPACE_/g;
  '

# Longer names can unsort an import block; lines past 100 columns are left to
# the author (ruff E501 on the changed files says where).
if [ -x backend/.venv/bin/ruff ]; then
  (cd backend && git diff HEAD --name-only --relative -- '*.py' \
    | xargs -r .venv/bin/ruff check -q --select I --fix >/dev/null 2>&1) || true
fi
echo "R5a renames applied; review with: git diff --stat, then ruff check on the changed files"
