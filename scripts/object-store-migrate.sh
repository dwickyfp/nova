#!/usr/bin/env bash
# Copy every bucket and object from a MinIO data volume into a running
# S3-compatible object store (RustFS), then verify the copy.
#
# The MinIO volume is kept: a temporary MinIO server reads it on the target's
# Docker network, publishes no port and is removed afterwards. Nothing is
# deleted on either side. Objects that already exist on the target are left
# as they are (`rc mirror` without --overwrite), so a second run only fills
# gaps. Users, policies and access keys are not copied: the target's init
# creates them again from the deployment's secrets, with the same keys.
#
# Settings (environment). Passwords are read from files and never printed or
# passed as arguments:
#   OBJECT_STORE_MIGRATE_SOURCE_VOLUME         the MinIO data volume
#   OBJECT_STORE_MIGRATE_SOURCE_ROOT_USER      MinIO's root user
#   OBJECT_STORE_MIGRATE_SOURCE_PASSWORD_FILE  file holding MinIO's root password
#   OBJECT_STORE_MIGRATE_NETWORK               Docker network of the target
#   OBJECT_STORE_MIGRATE_TARGET_ENDPOINT       target S3 endpoint on that network
#   OBJECT_STORE_MIGRATE_TARGET_ROOT_USER      target root user
#   OBJECT_STORE_MIGRATE_TARGET_PASSWORD_FILE  file holding the target root password
#   OBJECT_STORE_MIGRATE_REPORT                optional: write the JSON report here
#
# Exit status 0 means every source object is on the target with the same
# content (ETag, or size plus the recorded source ETag); the report lists the
# buckets with their object counts.
set -euo pipefail

# The last MinIO build LakeSpace ran (a mirror of RELEASE.2025-04-22T22-12-26Z),
# only to read the old volume.
MINIO_IMAGE="ghcr.io/teableio/minio@sha256:a1ea29fa28355559ef137d71fc570e508a214ec84ff8083e39bc5428980b015e"
# RustFS carries the `rc` client used for the copy and the check.
CLIENT_IMAGE="rustfs/rustfs:1.0.7@sha256:69bd3c4d8d79b74723bfd68c9fbd9085155d4d4b44a5a136d87502f3075cc68c"

need() { [ -n "${!1:-}" ] || { echo "object-store-migrate: set $1" >&2; exit 2; }; }
for v in SOURCE_VOLUME SOURCE_ROOT_USER SOURCE_PASSWORD_FILE NETWORK \
         TARGET_ENDPOINT TARGET_ROOT_USER TARGET_PASSWORD_FILE; do
  need "OBJECT_STORE_MIGRATE_$v"
done
src_volume=$OBJECT_STORE_MIGRATE_SOURCE_VOLUME
network=$OBJECT_STORE_MIGRATE_NETWORK
src_pw=$(cd "$(dirname "$OBJECT_STORE_MIGRATE_SOURCE_PASSWORD_FILE")" && pwd)/$(basename "$OBJECT_STORE_MIGRATE_SOURCE_PASSWORD_FILE")
dst_pw=$(cd "$(dirname "$OBJECT_STORE_MIGRATE_TARGET_PASSWORD_FILE")" && pwd)/$(basename "$OBJECT_STORE_MIGRATE_TARGET_PASSWORD_FILE")
# The password files may belong to container users, so only the containers
# read them; the host checks only that they exist.
[ -e "$src_pw" ] && [ -e "$dst_pw" ] || { echo "object-store-migrate: a password file does not exist" >&2; exit 2; }
docker volume inspect "$src_volume" >/dev/null 2>&1 || { echo "object-store-migrate: volume $src_volume does not exist" >&2; exit 2; }
docker network inspect "$network" >/dev/null 2>&1 || { echo "object-store-migrate: network $network does not exist" >&2; exit 2; }

suffix=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
source_name="object-store-migrate-source-$suffix"
secret_volume="object-store-migrate-secret-$suffix"
cleanup() {
  docker rm -f "$source_name" >/dev/null 2>&1 || true
  docker volume rm "$secret_volume" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# MinIO runs as the owner of its data, so the files it touches keep the owner
# the old service expects if it is ever started again.
owner=$(docker run --rm --entrypoint stat -v "$src_volume:/data:ro" "$CLIENT_IMAGE" -c '%u:%g' /data)

# The secret file can belong to another container user. Copy it into a
# temporary volume that only the source owner reads; it is removed on exit.
docker volume create "$secret_volume" >/dev/null
docker run --rm --user 0:0 -v "$src_pw:/in/source_password:ro" -v "$secret_volume:/out" \
  --entrypoint /bin/sh "$CLIENT_IMAGE" -ec \
  "cp /in/source_password /out/source_password && chown $owner /out /out/source_password && chmod 400 /out/source_password && chmod 500 /out"

docker run -d --name "$source_name" --network "$network" --user "$owner" \
  -v "$src_volume:/data" -v "$secret_volume:/run/migrate:ro" \
  -e MINIO_ROOT_USER="$OBJECT_STORE_MIGRATE_SOURCE_ROOT_USER" -e MINIO_BROWSER=off \
  --entrypoint /bin/sh "$MINIO_IMAGE" \
  -c 'MINIO_ROOT_PASSWORD=$(cat /run/migrate/source_password); export MINIO_ROOT_PASSWORD; exec minio server /data --address :9000' >/dev/null
for _ in $(seq 1 60); do
  if docker exec "$source_name" curl -fsS http://127.0.0.1:9000/minio/health/ready >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$source_name" curl -fsS http://127.0.0.1:9000/minio/health/ready >/dev/null \
  || { echo "object-store-migrate: the source MinIO did not become ready" >&2; docker logs --tail 20 "$source_name" >&2; exit 1; }

report=$(docker run --rm --user 0:0 --network "$network" \
  -v "$src_pw:/run/migrate/source_password:ro" -v "$dst_pw:/run/migrate/target_password:ro" \
  -e SOURCE="http://$source_name:9000" -e SOURCE_USER="$OBJECT_STORE_MIGRATE_SOURCE_ROOT_USER" \
  -e TARGET="$OBJECT_STORE_MIGRATE_TARGET_ENDPOINT" -e TARGET_USER="$OBJECT_STORE_MIGRATE_TARGET_ROOT_USER" \
  --entrypoint /bin/sh "$CLIENT_IMAGE" -ec '
    export RC_CONFIG_DIR="$(mktemp -d)"
    rc alias set src "$SOURCE" "$SOURCE_USER" "$(cat /run/migrate/source_password)" >/dev/null
    rc alias set dst "$TARGET" "$TARGET_USER" "$(cat /run/migrate/target_password)" >/dev/null
    buckets=$(rc bucket list src --json | jq -r ".items[].key | rtrimstr(\"/\")")
    out=""
    for b in $buckets; do
      rc bucket create "dst/$b" --ignore-existing >/dev/null
      rc mirror --no-progress --quiet "src/$b" "dst/$b" >&2
      rc diff -r --json "src/$b" "dst/$b" >/tmp/diff.json
      out="$out$(jq -c --arg b "$b" "{bucket: \$b, same: .summary.same, different: .summary.different, missing: .summary.only_first, target_only: .summary.only_second}" /tmp/diff.json)
"
    done
    printf "%s" "$out" | jq -s "{buckets: ., ok: all(.[]; .different == 0 and .missing == 0)}"
  ')

if [ -n "${OBJECT_STORE_MIGRATE_REPORT:-}" ]; then
  printf '%s\n' "$report" >"$OBJECT_STORE_MIGRATE_REPORT"
fi
printf '%s\n' "$report" | jq -r '.buckets[] | "object-store-migrate: \(.bucket): \(.same) objects match, \(.missing) missing, \(.different) different, \(.target_only) only on the target"'
if [ "$(printf '%s' "$report" | jq -r .ok)" != true ]; then
  echo "object-store-migrate: the copy is incomplete; the source volume is unchanged" >&2
  exit 1
fi
echo "object-store-migrate: every bucket and object from $src_volume is on the target"
