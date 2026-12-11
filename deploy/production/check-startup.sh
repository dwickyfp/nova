#!/usr/bin/env bash
# Startup checks of deploy/production/compose.yaml (W5 R12). Starts
# containers, so it runs in CI only, in its own throwaway Compose project
# and directory. Needs root (sudo) for init-secrets.sh.
#
#   1. Without the secret files, a service does not start.
#   2. With every secret still __REQUIRED__, each service that loads secrets
#      exits 78 at once, naming the secret.
#   3. An environment value still __REQUIRED__ stops the container, naming
#      the variable.
#   4. With secrets from init-secrets.sh, the infrastructure services start
#      healthy: the metadata database over verified TLS, Redis with its password, the
#      lake, the storage users and the catalog database.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
project=lakespace-r12-check
cp "$here/compose.yaml" "$work/compose.yaml"
compose() { docker compose -p "$project" -f "$work/compose.yaml" "$@"; }
cleanup() {
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  sudo rm -rf "$work"
}
trap cleanup EXIT
failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
pass() { echo "ok: $*"; }

# expect_refusal SERVICE PATTERN [run options...]: the service must exit 78
# within 90 seconds and print PATTERN. Its image is pulled first, outside the
# 90 seconds, which time the refusal and not the download.
expect_refusal() {
  local service=$1 pattern=$2 output status
  shift 2
  compose pull --quiet --ignore-buildable "$service" >/dev/null 2>&1 || true
  set +e
  output=$(timeout 90 docker compose -p "$project" -f "$work/compose.yaml" \
    run --rm --no-deps "$@" "$service" 2>&1)
  status=$?
  set -e
  if [ "$status" -eq 78 ] && grep -q -- "$pattern" <<<"$output"; then
    pass "$service refuses: $(grep -m1 -- "$pattern" <<<"$output")"
  else
    fail "$service: exit $status, expected 78 and '$pattern'. Output: $(tail -n 5 <<<"$output")"
  fi
}

echo "== 1. no secret files"
set +e
output=$(timeout 120 docker compose -p "$project" -f "$work/compose.yaml" \
  up --no-deps -d lakespace-redis 2>&1)
status=$?
set -e
if [ "$status" -ne 0 ] && grep -q "redis_password" <<<"$output"; then
  pass "start without secrets refused: $(grep -m1 redis_password <<<"$output")"
else
  fail "start without secrets: exit $status. Output: $(tail -n 5 <<<"$output")"
fi
compose down -v --remove-orphans >/dev/null 2>&1 || true

echo "== 2. every secret still __REQUIRED__"
mkdir -p "$work/secrets"
for secret in $(docker compose -f "$work/compose.yaml" config --format json \
    | python3 -c 'import json,sys; print(" ".join(json.load(sys.stdin)["secrets"]))'); do
  echo __REQUIRED__ >"$work/secrets/$secret"
  chmod 0644 "$work/secrets/$secret"
done
# `run --no-deps` skips the one-shot that writes the configuration volume.
compose up --no-deps lakespace-config >/dev/null 2>&1 || fail "lakespace-config did not write the configuration"
expect_refusal lakespace-redis "secret redis_password still holds __REQUIRED__"
expect_refusal lakespace-metadata-db "still holds __REQUIRED__"
expect_refusal lakespace-catalog-db "still holds __REQUIRED__"
expect_refusal lakespace-lake "secret lake_root_password still holds __REQUIRED__"
expect_refusal lakespace-lake-init "still holds __REQUIRED__"
expect_refusal lakespace-polaris "still holds __REQUIRED__"
expect_refusal lakespace-edge "secret edge_tls_cert still holds __REQUIRED__"

echo "== 3. an environment value still __REQUIRED__"
expect_refusal lakespace-redis "replace __REQUIRED__ in the deployment file: LAKESPACE_PROBE" \
  -e LAKESPACE_PROBE=__REQUIRED__

echo "== 4. generated secrets: infrastructure starts"
sudo rm -rf "$work/secrets"
sudo sh "$here/init-secrets.sh" "$work"
for secret in edge_tls_cert edge_tls_key worker_impersonation_password; do
  sudo grep -q __REQUIRED__ "$work/secrets/$secret" || fail "init-secrets.sh filled $secret"
done
loose=$(sudo find "$work/secrets" -type f -perm /077 ! -name metadata_tls_ca ! -name metadata_tls_cert ! -name edge_tls_cert)
[ -z "$loose" ] && pass "secret files are private" || fail "readable by others: $loose"
[ "$(sudo stat -c %u "$work/secrets/metadata_login_web")" = 10001 ] \
  && pass "metadata login belongs to the app user" || fail "metadata_login_web owner"
# The directory is root's: list and hash it as root.
digest() { sudo sh -c 'cd "$1" && sha256sum *' sh "$work/secrets" | sha256sum; }
before=$(digest)
sudo sh "$here/init-secrets.sh" "$work" >/dev/null
[ "$before" = "$(digest)" ] \
  && pass "init-secrets.sh keeps existing files" || fail "init-secrets.sh changed a file"

# The long-running services first, then the one-shot storage setup, which
# must exit 0: `up --wait` reports a listed one-shot that exits as a failure.
if compose up -d --wait --wait-timeout 300 \
    lakespace-redis lakespace-metadata-db lakespace-lake lakespace-catalog-db &&
  compose up lakespace-lake-init --exit-code-from lakespace-lake-init >/dev/null; then
  pass "infrastructure services healthy"
else
  fail "infrastructure services did not become healthy"
  compose ps -a
  compose logs --no-color --tail 40
fi
# The metadata database accepts only verified TLS; the password comes from the secret.
# A client container on the app network verifies the server against the CA.
if compose run --rm --no-deps -T --entrypoint sh \
    -v "$work/secrets/metadata_tls_ca:/ca.crt:ro" lakespace-metadata-db -c \
    'PGPASSWORD="$(cat /run/secrets/metadata_admin_password)" psql "host=lakespace-metadata-db dbname=$POSTGRES_DB user=lakespace_control_admin sslmode=verify-full sslrootcert=/ca.crt" -tAc "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()"' \
    2>/dev/null | grep -q '^t$'; then
  pass "the metadata database serves verified TLS"
else
  fail "metadata database TLS login"
fi
if compose exec -T lakespace-metadata-db sh -c \
    'PGPASSWORD="$(cat /run/secrets/metadata_admin_password)" psql "host=127.0.0.1 dbname=$POSTGRES_DB user=lakespace_control_admin sslmode=disable" -c "SELECT 1"' \
    >/dev/null 2>&1; then
  fail "the metadata database accepted a login without TLS"
else
  pass "the metadata database refuses logins without TLS"
fi
if compose exec -T lakespace-redis sh -c 'redis-cli ping' 2>/dev/null | grep -q NOAUTH; then
  pass "Redis requires its password"
else
  fail "Redis answered without a password"
fi
if compose exec -T lakespace-redis sh -c 'ps -o args | grep -v grep | grep -q requirepass'; then
  fail "Redis password visible in a command line"
else
  pass "Redis password not on a command line"
fi
status=$(docker inspect -f '{{.State.ExitCode}}' "$(compose ps -a -q lakespace-lake-init)")
[ "$status" = 0 ] && pass "storage users created" || fail "lake-init exit $status"
for service in lakespace-redis lakespace-metadata-db lakespace-lake lakespace-catalog-db; do
  if docker port "$(compose ps -q "$service")" | grep -q .; then
    fail "$service publishes a port"
  fi
done
compose logs --no-color >"$work/logs.txt" 2>&1
leaked=""
for secret in redis_password metadata_admin_password lake_root_password catalog_db_admin_password; do
  if sudo grep -q -F -f "$work/secrets/$secret" "$work/logs.txt"; then leaked="$leaked $secret"; fi
done
[ -z "$leaked" ] && pass "no secret value in the container logs" || fail "in the container logs:$leaked"
if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed" >&2
  exit 1
fi
echo "all startup checks passed"
