#!/usr/bin/env bash
# Rebrand R2: the Rust engine workspace (Nova -> LakeSpace).
#
# Repeatable and idempotent. Run it from the repository root on any branch,
# before or after rebasing onto the R2 commit, to apply the same renames to
# the branch's own changes:
#
#   scripts/rebrand/r2-engine-workspace.sh               # rename in tracked files
#   scripts/rebrand/r2-engine-workspace.sh --env-file F  # rename keys in an env file
#
# What it renames (nothing here is in the product path before W5, so no aliases):
#   * the crates and binaries nova-{sql,iceberg,iceberg-write,testkit,gateway,
#     policy,dr,spark-connect,migrate} -> lakespace-*, their directories and
#     library names nova_* -> lakespace_*
#   * engine types Nova* -> LakeSpace*, engine functions and identifiers
#     nova_* -> lakespace_*, and "Nova" in engine prose
#   * the engine's internal error codes NOVA_* -> LAKESPACE_*
#   * engine test settings NOVA_TEST_{S3_ENDPOINT,POLARIS_URI,CATALOG,BUCKET},
#     NOVA_POLICY_STORE_TEST_*, NOVA_UPDATE_GOLDEN, NOVA_MAVEN_MIRROR,
#     NOVA_CHAOS_{SEED,SECS} and NOVA_WA_ROWS -> LAKESPACE_*
#   * the sign-in scheme `authorization: Nova-Assertion` -> `LakeSpace-Assertion`
#   * the Java fixtures package nova.fixtures -> lakespace.fixtures
#   * the dialect's reserved prefix nova$ -> lakespace$ (NSQL-LEX-006): internal
#     functions, catalogs and stream columns. The streams module's persisted
#     NOVA$ batch columns (upper case) are not engine names and stay.
#
# What stays, for a later phase: the engine database, schemas and roles
# (nova_engine*, nova_meta*, nova_control), Polaris principals, realm and
# catalog (nova_planner, ..., catalog `nova`), buckets and other persisted
# names (W5); Compose services, hosts and images such as nova-gateway:32010
# and docker/nova-gateway.Dockerfile, and runtime env such as NOVA_ENGINE (R5);
# document IDs (NOVA-TXN-002, NOVA_RECOVERY_PROTOCOL) and NSQL-* IDs (never).
#
# Lines marked `rebrand-r1: keep` or `rebrand-r2: keep` are skipped. History
# is left alone: reports, benchmarks, research, proposals, specs, imported
# source specs, applied migrations and this directory.
set -euo pipefail

CRATES='sql|iceberg-write|iceberg|testkit|policy|dr|spark-connect|migrate'
LIBS='sql|iceberg_write|iceberg|testkit|policy|dr|spark_connect|migrate|gateway'
CODES='WRITE_CONFLICT|UNSUPPORTED_ENCRYPTION|INVALID_DELETE_FILE|UNSUPPORTED_DELETE_FORMAT'
CODES+='|UNKNOWN_COLUMN|ORPHAN_ABORTED|INVALID_VALUE|INVALID_POLICY|UNSUPPORTED_ROW_LEVEL'
CODES+='|UNSUPPORTED_FILE_FORMAT|UNKNOWN_POOL|STREAM_BROKEN_SOURCE|MERGE_CARDINALITY_VIOLATION'
CODES+='|JOB_FENCED|INVALID_ALTER|EXPIRY_UNRESOLVED|CHANGES_REQUIRED|RETRYABLE|SCAN_TASK|SCAN_CODEC'
ENV='NOVA_(?=TEST_(?:S3_ENDPOINT|POLARIS_URI|CATALOG|BUCKET)\b|POLICY_STORE_TEST_\w|UPDATE_GOLDEN\b'
ENV+='|MAVEN_MIRROR\b|CHAOS_(?:SEED|SECS)\b|WA_ROWS\b)'
# Persisted or later-phase snake_case names in the engine (W5 unless noted).
KEEP='engine|engine_app|engine_owner|meta\w*|control|planner|writer|executor|maintenance'
KEEP+='|policy_admin|object_ownership|policy_revision|admin|test|lake|system|demo|analytics'
KEEP+='|sales|retail_field|starrocks'
export CRATES LIBS CODES ENV KEEP

# Keys of env files (KEY=value lines) only.
if [ "${1:-}" = "--env-file" ]; then
  file=${2:?usage: $0 --env-file <path>}
  perl -pi -e 's/^(\s*(?:export\s+)?)$ENV{ENV}/$1LAKESPACE_/' "$file"
  echo "renamed engine test env keys in $file"
  exit 0
fi

[ -d .git ] || [ -f .git ] || { echo "run from the repository root" >&2; exit 1; }

# 1. Directories.
move() { if [ -e "$1" ] && [ ! -e "$2" ]; then mkdir -p "$(dirname "$2")"; git mv "$1" "$2"; fi; }
for crate in sql iceberg iceberg-write testkit gateway policy dr spark-connect migrate; do
  move "engine/crates/nova-$crate" "engine/crates/lakespace-$crate"
done
for fixture in iceberg-java ranger-java; do
  move "engine/fixtures/$fixture/src/main/java/nova" "engine/fixtures/$fixture/src/main/java/lakespace"
done

# Engine type names (with the Nova or LakeSpace prefix, so a second run finds
# the same set); docs rename only these, not backend classes such as NovaEngine.
TYPES=$( { git grep -ohP '\b(?:Nova|LakeSpace)[A-Z][A-Za-z0-9]*' -- 'engine/*.rs' 'engine/*.java' || true; } \
  | sed -E 's/^(Nova|LakeSpace)//' | sort -u | paste -sd'|' -)
export TYPES

# 2. Contents. Engine-only rules apply under engine/ and, for type and crate
# names, the native-engine architecture docs.
PATTERN='(?i)nova'
git grep -lzP "$PATTERN" -- . \
  ':!docs/reports/**' ':!docs/benchmarks/**' ':!docs/research/**' ':!docs/proposals/**' \
  ':!docs/testing/**' ':!docs/specs/**' ':!docs/architecture/*/source/**' \
  ':!backend/metadata_migrations/**' ':!backend/migrations/**' ':!engine/crates/*/migrations/**' \
  ':!scripts/rebrand/**' ':!.github/rebrand-guard/**' ':!.github/scripts/*rebrand_guard.py' \
  ':!backend/coverage.xml' ':!**/*.png' ':!**/*.jpg' ':!**/*.gz' ':!**/*.xml.gz' \
  | xargs -0 -r perl -pi -e '
    # 2 = engine/, 1 = native-engine docs and CI (crate names only), 0 = elsewhere.
    my $engine = $ARGV =~ m{^engine/} ? 2
      : $ARGV =~ m{^(?:docs/architecture/native-engine/|\.github/)} ? 1 : 0;
    next if /rebrand-r[12]: keep/;
    # Crate, binary and library names. Elsewhere only paths and commands, so
    # nova_sql in notebooks or nova-sql-skill in prompts are not touched.
    if ($engine) {
      s/(?<![-\w.])nova-($ENV{CRATES})\b/lakespace-$1/g;   # not ADR-002-nova-sql-dialect.md
      s/\bnova_($ENV{LIBS})\b/lakespace_$1/g;
    }
    s{(-p |--bin |crates/|target/(?:debug|release)/|bin/|CARGO_BIN_EXE_)nova-($ENV{CRATES}|gateway)\b}{$1lakespace-$2}g;
    s/\bthe nova-($ENV{CRATES}|gateway) (binary|process|crate)/the lakespace-$1 $2/g;
    s/(``|`)nova-($ENV{CRATES}|gateway)(``|`)( binary| process| crate|\x27s wire)/$1lakespace-$2$3$4/g;
    # Output of the gateway binary itself; the Compose service and host stay (R5).
    s/\bnova-gateway( listening on | audit: | is not built|\x27s )/lakespace-gateway$1/g;
    if ($engine == 2) {
      s/(?<![-\w.])nova-gateway(?![-\w.:]|\.Dockerfile)/lakespace-gateway/g;
      s/(?<![-\w.])nova-gateway(?=\/|-\{|:\{|: )/lakespace-gateway/g;
    }
    s/`nova-gateway`/`lakespace-gateway`/g if $engine == 1 && $ARGV !~ m{^\.github/};
    # Codes, test settings, the sign-in scheme and the Java package, everywhere.
    s/\bNOVA_($ENV{CODES})\b/LAKESPACE_$1/g;
    s/\b$ENV{ENV}/LAKESPACE_/g;
    s/\bNova-Assertion\b/LakeSpace-Assertion/g;
    s/\bnova\.fixtures\b/lakespace.fixtures/g;
    s{java/nova/fixtures\b}{java/lakespace/fixtures}g;
    s/(?<![\w\$])nova\$/lakespace\$/g;
    # Engine types, identifiers and prose.
    s/\bNova(?=[A-Z][a-z])/LakeSpace/g if $engine == 2;
    s/\bNova(?=(?:$ENV{TYPES})\b)/LakeSpace/g if $engine == 1 && length $ENV{TYPES};
    if ($engine == 2) {
      s/(?<![-\w])nova_(?!(?:$ENV{KEEP})\b)([a-z0-9]\w*)/lakespace_$1/g;
      s/(?<=[a-z0-9]_)nova(?=_[a-z]|\b)(?!\$)/lakespace/g;   # not_nova, decode_nova, test names
      s/\bNova\b(?!-Assertion|_)/LakeSpace/g;
    }
  '

# Longer names can push Rust lines past rustfmt's width.
if command -v cargo >/dev/null; then (cd engine && cargo fmt); fi
echo "R2 renames applied; review with: git diff -M --stat"
